import crypto from "node:crypto";
import { THREADS_AUTH_ORIGIN } from "./config.js";

// Threads connection: token checks, OAuth completion and automatic renewal.
// Kept apart from Instagram (own app id/secret, own aqua-env key
// THREADS_ACCESS_TOKEN, own SocialConnection row "threads").
//
//   verify   checks a token with Meta: GET /me (account id + username) and,
//            when Meta answers it, debug_token (validity, app, scopes,
//            expiry). The stored token is verified as is: no new login is
//            needed for the token already saved in aqua-env.
//   connect  OAuth callback for platform "threads": code -> short-lived ->
//            long-lived token, verified, then saved encrypted in aqua-env.
//   renew    refreshes the long-lived token (th_refresh_token) before it
//            expires; the new token is verified (same account) before it
//            replaces the stored one. A lease on the connection row keeps two
//            instances from refreshing at once.
//
// Never logs, returns or stores a token outside aqua-env; only a 12-char
// SHA-256 fingerprint is kept on the connection row.

export const THREADS_TOKEN_KEY = "THREADS_ACCESS_TOKEN";
export const THREADS_SCOPES = Object.freeze([
  "threads_basic",
  "threads_content_publish",
]);
export const CALLBACK_PATH = "/v1/social/meta/callback";
// Renew when the token has less than this left (Meta: long-lived tokens last
// 60 days and can be refreshed once they are 24 hours old).
export const RENEW_BEFORE_MS = 15 * 24 * 60 * 60 * 1000;
export const MIN_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;
const RENEW_LEASE_MS = 5 * 60 * 1000;
// A failed renewal is tried again after this.
const RENEW_RETRY_MS = 6 * 60 * 60 * 1000;
// verifyIfNeeded: one automatic check per token per this period.
const AUTO_VERIFY_EVERY_MS = 10 * 60 * 1000;

export class ThreadsAuthError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.name = "ThreadsAuthError";
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

export const fingerprint = (token) =>
  token
    ? crypto
        .createHash("sha256")
        .update(String(token))
        .digest("hex")
        .slice(0, 12)
    : null;

const safe = (text) =>
  String(text ?? "")
    .replace(/[A-Za-z0-9_\-|.]{32,}/g, "[redacted]")
    .slice(0, 300);

const toDate = (seconds) =>
  Number(seconds) > 0 ? new Date(Number(seconds) * 1000) : null;

export const createThreadsAuth = ({
  getConfig,
  graph,
  Connection,
  envStore,
  now = () => new Date(),
  log = console,
}) => {
  const line = (level, data) =>
    log[level]?.(JSON.stringify({ scope: "threads-auth", ...data }));
  const platform = "threads";
  const autoVerified = new Map();

  const currentToken = () => String(getConfig().accessToken || "").trim();

  // What is missing for publishing with the stored token (token checks need
  // only the token; OAuth also needs the app id, secret and redirect URI).
  const readiness = () => {
    const config = getConfig();
    const missing = [];
    if (!config.appId) missing.push("THREADS_APP_ID");
    if (!config.appSecret) missing.push("THREADS_APP_SECRET");
    if (!config.redirectUri) missing.push("THREADS_REDIRECT_URI");
    const problems = [];
    if (config.redirectUri) {
      try {
        const { pathname, protocol } = new URL(config.redirectUri);
        if (protocol !== "https:")
          problems.push("THREADS_REDIRECT_URI must use https.");
        if (pathname !== CALLBACK_PATH)
          problems.push(
            `THREADS_REDIRECT_URI should end with ${CALLBACK_PATH} (the shared Meta callback).`,
          );
      } catch {
        problems.push("THREADS_REDIRECT_URI is not a valid URL.");
      }
    }
    if (!config.enabled) problems.push("THREADS_ENABLED is off.");
    return { config, missing, problems };
  };

  const authorizeUrl = (state) => {
    const { config } = readiness();
    const url = new URL(`${THREADS_AUTH_ORIGIN}/oauth/authorize`);
    url.searchParams.set("client_id", config.appId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("scope", THREADS_SCOPES.join(","));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    return url.toString();
  };

  // Every check a token must pass. { requireLifetime } refuses tokens about
  // to expire (new tokens only; the stored one is renewed instead).
  const verify = async (token, { requireLifetime = false, known } = {}) => {
    const config = getConfig();
    let me;
    try {
      me = await graph.me(token);
    } catch (error) {
      throw new ThreadsAuthError(
        error?.code === "THREADS_TOKEN_INVALID"
          ? "token_invalid"
          : "check_failed",
        error?.code === "THREADS_TOKEN_INVALID"
          ? "Threads says the token is invalid or expired."
          : `Threads could not be asked: ${safe(error?.message)}`,
      );
    }
    const account = {
      id: String(me?.id || ""),
      username: me?.username ? String(me.username) : null,
    };
    if (!account.id)
      throw new ThreadsAuthError(
        "token_invalid",
        "Threads sent no account id.",
      );
    if (config.expectedUserId && account.id !== config.expectedUserId)
      throw new ThreadsAuthError(
        "wrong_account",
        "The token is for a different Threads account than THREADS_USER_ID.",
      );
    if (known?.accountId && known.accountId !== account.id)
      throw new ThreadsAuthError(
        "wrong_account",
        "The token is for a different Threads account than the connected one.",
      );

    // debug_token is best effort: older apps may not answer it.
    let info = null;
    try {
      info = (await graph.debugToken(token))?.data || null;
    } catch {
      info = null;
    }
    if (info && info.is_valid === false)
      throw new ThreadsAuthError(
        "token_invalid",
        "Threads says it isn't valid.",
      );
    if (info?.app_id && config.appId && String(info.app_id) !== config.appId)
      throw new ThreadsAuthError(
        "token_wrong_app",
        "The token belongs to another Meta app than THREADS_APP_ID.",
      );
    const scopes = Array.isArray(info?.scopes) ? info.scopes.map(String) : null;
    if (scopes) {
      const missing = THREADS_SCOPES.filter((s) => !scopes.includes(s));
      if (missing.length)
        throw new ThreadsAuthError(
          "missing_permissions",
          `Missing permissions: ${missing.join(", ")}.`,
        );
    }
    const expiresAt = toDate(info?.expires_at) || known?.expiresAt || null;
    if (
      requireLifetime &&
      expiresAt &&
      expiresAt.getTime() < now().getTime() + MIN_TOKEN_LIFETIME_MS
    )
      throw new ThreadsAuthError(
        "token_expiring",
        "The token expires within a day.",
      );
    return {
      account,
      tokenType: info?.type ? String(info.type) : "USER",
      expiresAt,
      issuedAt: toDate(info?.issued_at) || known?.issuedAt || null,
      dataAccessExpiresAt: toDate(info?.data_access_expires_at),
      scopes: scopes || known?.scopes || [],
      scopesKnown: Boolean(scopes),
    };
  };

  const record = (fields) =>
    Connection.updateOne(
      { platform },
      { $set: fields, $setOnInsert: { platform } },
      { upsert: true },
    );

  const checkedFields = (checked, token, at) => ({
    accountId: checked.account.id,
    username: checked.account.username,
    tokenType: checked.tokenType,
    expiresAt: checked.expiresAt,
    issuedAt: checked.issuedAt,
    dataAccessExpiresAt: checked.dataAccessExpiresAt,
    scopes: checked.scopes,
    tokenFingerprint: fingerprint(token),
    lastCheckedAt: at,
    lastCheckOk: true,
    lastSuccessAt: at,
    lastError: null,
    deauthorizedAt: null,
  });

  // Checks the stored THREADS_ACCESS_TOKEN and records the account it
  // belongs to (Test connection, and the first check after a deploy).
  const test = async () => {
    const token = currentToken();
    if (!token)
      throw new ThreadsAuthError(
        "NOT_CONNECTED",
        "No Threads token is stored yet (THREADS_ACCESS_TOKEN).",
        409,
      );
    const at = now();
    const doc = await Connection.findOne({ platform });
    // Expiry learned from a renewal is kept while the token is the same.
    const sameToken = doc?.tokenFingerprint === fingerprint(token);
    try {
      const checked = await verify(token, {
        known: sameToken
          ? {
              expiresAt: doc?.expiresAt || null,
              issuedAt: doc?.issuedAt || null,
              scopes: doc?.scopes || [],
            }
          : undefined,
      });
      await record({
        ...checkedFields(checked, token, at),
        ...(doc?.connectedAt ? {} : { connectedAt: at }),
      });
      line("info", {
        event: "test_ok",
        accountId: checked.account.id,
        expiryKnown: Boolean(checked.expiresAt),
      });
    } catch (error) {
      const message =
        error instanceof ThreadsAuthError
          ? `${error.code}: ${error.message}`
          : "unexpected: the check failed";
      await record({
        lastCheckedAt: at,
        lastCheckOk: false,
        lastError: safe(message),
        tokenFingerprint: fingerprint(token),
      });
      line("warn", { event: "test_failed", reason: error?.code });
    }
    autoVerified.set(fingerprint(token), at.getTime());
    return status();
  };

  // The first check of a token nobody has checked yet (e.g. right after a
  // deploy, or a token pasted in Settings → Environment). Cheap when done.
  const verifyIfNeeded = async () => {
    const token = currentToken();
    if (!token || !getConfig().enabled) return { checked: false };
    const fp = fingerprint(token);
    const doc = await Connection.findOne({ platform });
    // Checked already: only a failed check (e.g. Meta was down) is repeated,
    // at most every 30 minutes.
    if (
      doc?.tokenFingerprint === fp &&
      doc?.lastCheckedAt &&
      (doc.lastCheckOk ||
        now().getTime() - new Date(doc.lastCheckedAt).getTime() <
          3 * AUTO_VERIFY_EVERY_MS)
    )
      return { checked: false };
    const last = autoVerified.get(fp);
    if (last && now().getTime() - last < AUTO_VERIFY_EVERY_MS)
      return { checked: false };
    await test();
    return { checked: true };
  };

  // OAuth callback (platform "threads"): returns nothing on success, throws
  // ThreadsAuthError with a CALLBACK_REASONS code otherwise.
  const completeCallback = async ({ code, createdBy }) => {
    const { config } = readiness();
    let shortToken;
    try {
      const exchanged = await graph.exchangeCode({
        code,
        redirectUri: config.redirectUri,
      });
      shortToken = String(exchanged?.access_token || "");
      if (!shortToken) throw new Error("No access token");
    } catch (error) {
      const expired = /expired|been used|authorization code/i.test(
        error?.message || "",
      );
      throw new ThreadsAuthError(
        expired ? "code_expired" : "exchange_failed",
        safe(error?.message),
      );
    }
    let token;
    let expiresAt = null;
    try {
      const long = await graph.exchangeLongLived(shortToken);
      token = String(long?.access_token || "");
      if (!token) throw new Error("No long-lived token");
      if (Number(long?.expires_in) > 0)
        expiresAt = new Date(now().getTime() + Number(long.expires_in) * 1000);
    } catch (error) {
      throw new ThreadsAuthError("exchange_failed", safe(error?.message));
    }
    const checked = await verify(token, {
      requireLifetime: true,
      known: { expiresAt, issuedAt: now() },
    });
    try {
      await envStore.set(
        THREADS_TOKEN_KEY,
        { value: token, secret: true },
        createdBy || null,
      );
    } catch (error) {
      throw new ThreadsAuthError("store_failed", safe(error?.message));
    }
    const at = now();
    try {
      await record({
        ...checkedFields(checked, token, at),
        connectedAt: at,
        connectedBy: createdBy || null,
        lastAttemptAt: at,
        lastAttemptError: null,
        lastRefreshError: null,
      });
    } catch (error) {
      line("warn", { event: "record_failed", message: safe(error?.message) });
    }
    line("info", { event: "connected", accountId: checked.account.id });
  };

  const recordAttempt = (reason) =>
    record({ lastAttemptAt: now(), lastAttemptError: safe(reason) }).catch(
      () => {},
    );

  // Refreshes the stored token when it is due (or always with force).
  const renew = async ({ force = false, actorId = null } = {}) => {
    const token = currentToken();
    if (!token) return { renewed: false, reason: "no_token" };
    const config = getConfig();
    if (!config.enabled) return { renewed: false, reason: "disabled" };
    const at = now();
    const doc = await Connection.findOne({ platform });
    if (doc?.deauthorizedAt) return { renewed: false, reason: "deauthorized" };
    const fp = fingerprint(token);
    const expiresAt =
      doc?.tokenFingerprint === fp && doc?.expiresAt
        ? new Date(doc.expiresAt)
        : null;
    if (!force) {
      if (expiresAt && expiresAt.getTime() - at.getTime() > RENEW_BEFORE_MS)
        return { renewed: false, reason: "not_due", expiresAt };
      if (
        doc?.lastRefreshAttemptAt &&
        doc?.lastRefreshError &&
        at.getTime() - new Date(doc.lastRefreshAttemptAt).getTime() <
          RENEW_RETRY_MS
      )
        return { renewed: false, reason: "retry_later" };
    }
    if (expiresAt && expiresAt.getTime() <= at.getTime())
      return { renewed: false, reason: "expired" };

    // Lease: only one instance refreshes.
    const leased = await Connection.findOneAndUpdate(
      {
        platform,
        $or: [
          { refreshLockedUntil: null },
          { refreshLockedUntil: { $exists: false } },
          { refreshLockedUntil: { $lt: at } },
        ],
      },
      {
        $set: {
          refreshLockedUntil: new Date(at.getTime() + RENEW_LEASE_MS),
          lastRefreshAttemptAt: at,
        },
      },
      { new: true },
    );
    if (!leased) return { renewed: false, reason: "locked" };

    const release = (fields) =>
      Connection.updateOne(
        { platform },
        { $set: { refreshLockedUntil: null, ...fields } },
      ).catch(() => {});

    let fresh;
    let freshExpiresAt = null;
    try {
      const result = await graph.refresh(token);
      fresh = String(result?.access_token || "");
      if (!fresh) throw new Error("Threads sent no token");
      if (Number(result?.expires_in) > 0)
        freshExpiresAt = new Date(
          now().getTime() + Number(result.expires_in) * 1000,
        );
    } catch (error) {
      const reason = `${error?.code || "refresh_failed"}: ${safe(error?.message)}`;
      await release({ lastRefreshError: reason });
      line("warn", { event: "renew_failed", code: error?.code || null });
      return { renewed: false, reason: "refresh_failed", error: reason };
    }
    let checked;
    try {
      checked = await verify(fresh, {
        known: {
          accountId: doc?.accountId || null,
          expiresAt: freshExpiresAt,
          issuedAt: now(),
        },
      });
    } catch (error) {
      const reason = `${error?.code || "verify_failed"}: ${safe(error?.message)}`;
      await release({ lastRefreshError: reason });
      line("warn", { event: "renew_rejected", code: error?.code || null });
      return { renewed: false, reason: "verify_failed", error: reason };
    }
    try {
      await envStore.set(
        THREADS_TOKEN_KEY,
        { value: fresh, secret: true },
        actorId,
      );
    } catch (error) {
      const reason = `store_failed: ${safe(error?.message)}`;
      await release({ lastRefreshError: reason });
      line("warn", { event: "renew_store_failed" });
      return { renewed: false, reason: "store_failed", error: reason };
    }
    const done = now();
    await release({
      ...checkedFields(checked, fresh, done),
      lastRefreshedAt: done,
      lastRefreshError: null,
    });
    autoVerified.set(fingerprint(fresh), done.getTime());
    line("info", {
      event: "renewed",
      expiresAt: checked.expiresAt ? checked.expiresAt.toISOString() : null,
    });
    return { renewed: true, expiresAt: checked.expiresAt };
  };

  const iso = (value) => (value ? new Date(value).toISOString() : null);
  const view = (doc) => ({
    accountId: doc?.accountId || null,
    username: doc?.username || null,
    tokenType: doc?.tokenType || null,
    expiresAt: iso(doc?.expiresAt),
    neverExpires: false,
    dataAccessExpiresAt: iso(doc?.dataAccessExpiresAt),
    scopes: doc?.scopes || [],
    tokenFingerprint: doc?.tokenFingerprint || null,
    connectedAt: iso(doc?.connectedAt),
    lastCheckedAt: iso(doc?.lastCheckedAt),
    lastCheckOk: doc?.lastCheckOk ?? null,
    lastSuccessAt: iso(doc?.lastSuccessAt),
    lastError: doc?.lastError || null,
    lastAttemptAt: iso(doc?.lastAttemptAt),
    lastAttemptError: doc?.lastAttemptError || null,
    lastRefreshedAt: iso(doc?.lastRefreshedAt),
    lastRefreshAttemptAt: iso(doc?.lastRefreshAttemptAt),
    lastRefreshError: doc?.lastRefreshError || null,
    deauthorizedAt: iso(doc?.deauthorizedAt),
  });

  const status = async () => {
    const { config, missing, problems } = readiness();
    const doc = await Connection.findOne({ platform });
    const token = currentToken();
    return {
      platform,
      // OAuth (Connect / Reconnect) needs every setting; publishing only the
      // verified token.
      ready: !missing.length && !problems.length,
      missing,
      problems,
      appId: config.appId,
      redirectUri: config.redirectUri,
      configuredAccountId: config.expectedUserId,
      configuredUsername: null,
      enabled: config.enabled,
      tokenStored: Boolean(token),
      currentTokenFingerprint: fingerprint(token),
      // The token is read on every call: a new one is used without a restart.
      restartRequired: false,
      renewBeforeDays: RENEW_BEFORE_MS / (24 * 60 * 60 * 1000),
      connection: doc ? view(doc) : null,
    };
  };

  // Can posts go to Threads now? (token stored, checked OK for this token,
  // not deauthorized). Returns { ok, code, message, userId }.
  const publishReadiness = async () => {
    const config = getConfig();
    if (!config.enabled)
      return {
        ok: false,
        code: "THREADS_DISABLED",
        message: "THREADS_ENABLED is off",
      };
    const token = currentToken();
    if (!token)
      return {
        ok: false,
        code: "THREADS_NOT_CONNECTED",
        message: "No Threads token is stored",
      };
    const doc = await Connection.findOne({ platform });
    if (doc?.deauthorizedAt)
      return {
        ok: false,
        code: "THREADS_DEAUTHORIZED",
        message: "The Threads account removed the app; reconnect Threads",
      };
    if (!doc?.lastCheckOk || doc.tokenFingerprint !== fingerprint(token))
      return {
        ok: false,
        code: "THREADS_NOT_VERIFIED",
        message: "The Threads token hasn't passed Test connection yet",
      };
    return { ok: true, userId: doc.accountId };
  };

  return {
    readiness,
    authorizeUrl,
    verify,
    test,
    verifyIfNeeded,
    completeCallback,
    recordAttempt,
    renew,
    status,
    publishReadiness,
  };
};
