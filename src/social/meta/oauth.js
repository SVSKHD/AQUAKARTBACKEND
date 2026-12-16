import crypto from "node:crypto";
import { THREADS_SCOPES, ThreadsAuthError } from "./threadsAuth.js";

// Meta OAuth (Facebook Login for Business with a configuration, config_id)
// for connecting the Aquakart Instagram account from the CRM.
//
//   authorize: admin (settings.manage) asks for a Meta link. A random state
//              is stored hashed (single use, 10 min) with the CRM origin.
//   callback:  Meta redirects to META_REDIRECT_URI with ?code&state (or
//              ?error=access_denied). The state is consumed atomically, the
//              code exchanged (GET /oauth/access_token), the token inspected
//              (debug_token) and the configured Instagram account read with
//              it. Only when every check passes is INSTAGRAM_ACCESS_TOKEN
//              replaced (aqua-env, encrypted). The admin is sent back to the
//              CRM with ?meta=connected|error&reason=<code>; never a token.
//
// Tokens, codes, states and the app secret are never logged or returned.
// The token's real expiry comes from debug_token (system-user tokens
// usually never expire); nothing assumes 60 days.

export const STATE_TTL_MS = 10 * 60 * 1000;
// A token that expires sooner than this is refused (it would stop working
// before anyone notices).
export const MIN_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const GRAPH_ORIGIN = "https://graph.facebook.com";
export const DIALOG_ORIGIN = "https://www.facebook.com";
export const DEFAULT_RETURN_ORIGIN = "https://admin.aquakart.co.in";
export const RETURN_ORIGINS = Object.freeze([
  "https://admin.aquakart.co.in",
  "http://localhost:4000",
  "http://localhost:5173",
  "http://localhost:3000",
]);
export const RETURN_PATH = "/dashboard";
export const RETURN_TAB = "social-posts";

// Per platform: what a token must be allowed to do and which aqua-env key
// holds it. Every platform reuses the same callback URL (the state records
// the platform). Threads has its own Meta app and is handled by
// threadsAuth.js (THREADS_APP_ID / THREADS_APP_SECRET / THREADS_REDIRECT_URI).
export const PLATFORMS = Object.freeze({
  instagram: Object.freeze({
    requiredScopes: Object.freeze([
      "instagram_basic",
      "instagram_content_publish",
    ]),
    tokenKey: "INSTAGRAM_ACCESS_TOKEN",
  }),
  threads: Object.freeze({
    requiredScopes: THREADS_SCOPES,
    tokenKey: "THREADS_ACCESS_TOKEN",
  }),
});

// Reasons sent back to the CRM (?reason=). Stable codes, no details.
export const CALLBACK_REASONS = Object.freeze([
  "invalid_state",
  "expired_state",
  "replayed_state",
  "denied",
  "authorization_failed",
  "missing_code",
  "code_expired",
  "exchange_failed",
  "token_invalid",
  "token_wrong_app",
  "token_expiring",
  "missing_permissions",
  "wrong_account",
  "not_configured",
  "store_failed",
  "check_failed",
  "unexpected",
]);

export class MetaOAuthError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.name = "MetaOAuthError";
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

class GraphCallError extends Error {
  constructor({ status, code, subcode, message }) {
    super(message || "Meta request failed");
    this.status = status;
    this.graphCode = code;
    this.graphSubcode = subcode;
  }
}

const sha256 = (text) =>
  crypto.createHash("sha256").update(String(text)).digest("hex");

export const tokenFingerprint = (token) =>
  token ? sha256(token).slice(0, 12) : null;

// Meta error text can echo parameters; strip anything token-like.
export const redact = (text) =>
  String(text ?? "")
    .replace(/[A-Za-z0-9_\-|.]{32,}/g, "[redacted]")
    .slice(0, 300);

export const safeReturnOrigin = (value) => {
  if (typeof value !== "string" || !value) return DEFAULT_RETURN_ORIGIN;
  try {
    const { origin } = new URL(value);
    return RETURN_ORIGINS.includes(origin) ? origin : DEFAULT_RETURN_ORIGIN;
  } catch {
    return DEFAULT_RETURN_ORIGIN;
  }
};

// Instagram keeps its original return URL; other platforms add
// &platform=<name> so the CRM shows the right panel's message.
export const crmReturnUrl = (origin, params) => {
  const url = new URL(RETURN_PATH, safeReturnOrigin(origin));
  url.searchParams.set("tab", RETURN_TAB);
  for (const [key, value] of Object.entries(params))
    if (value) url.searchParams.set(key, value);
  return url.toString();
};

const toDate = (seconds) =>
  Number(seconds) > 0 ? new Date(Number(seconds) * 1000) : null;

export const createMetaOAuth = ({
  getConfig,
  getInstagramConfig,
  State,
  Connection,
  envStore,
  // Threads connection service (threadsAuth.js); without it Threads is
  // refused as unsupported.
  threads = null,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  log = console,
  timeoutMs = 20000,
  // Token the publishing tools loaded at startup; a different stored token
  // only takes effect for publishing after a restart.
  startupFingerprint = tokenFingerprint(
    String(process.env.INSTAGRAM_ACCESS_TOKEN || "").trim(),
  ),
}) => {
  const line = (level, data) =>
    log[level]?.(JSON.stringify({ scope: "meta-oauth", ...data }));

  const version = () => getInstagramConfig().apiVersion;

  const graphGet = async (path, params = {}, token) => {
    const url = new URL(`${GRAPH_ORIGIN}/${version()}/${path}`);
    for (const [key, value] of Object.entries(params))
      url.searchParams.set(key, String(value));
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new GraphCallError({
        status: 0,
        message:
          error?.name === "TimeoutError"
            ? "Meta did not answer in time"
            : "Meta could not be reached",
      });
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok || body?.error) {
      throw new GraphCallError({
        status: response.status,
        code: body?.error?.code,
        subcode: body?.error?.error_subcode,
        message: redact(body?.error?.message || `HTTP ${response.status}`),
      });
    }
    return body || {};
  };

  // Settings needed for a connection, with the names of the missing ones.
  const readiness = (platform = "instagram") => {
    const config = getConfig();
    const instagram = getInstagramConfig();
    const missing = [];
    if (!config.appId) missing.push("META_APP_ID");
    if (!config.configId) missing.push("META_CONFIG_ID");
    if (!config.appSecret) missing.push("META_APP_SECRET");
    if (!config.redirectUri) missing.push("META_REDIRECT_URI");
    if (platform === "instagram" && !/^\d{5,30}$/.test(instagram.userId || ""))
      missing.push("INSTAGRAM_USER_ID");
    const problems = [];
    if (
      platform === "instagram" &&
      instagram.graphBaseUrl &&
      instagram.graphBaseUrl !== GRAPH_ORIGIN
    )
      problems.push(
        "INSTAGRAM_GRAPH_BASE_URL is not https://graph.facebook.com; tokens from Facebook Login only work there.",
      );
    return { config, instagram, missing, problems };
  };

  const authorize = async ({ platform = "instagram", userId, returnTo }) => {
    if (!Object.hasOwn(PLATFORMS, platform))
      throw new MetaOAuthError(
        "UNSUPPORTED_PLATFORM",
        `Connecting ${platform} is not supported yet.`,
        400,
      );
    if (platform === "threads" && !threads)
      throw new MetaOAuthError(
        "UNSUPPORTED_PLATFORM",
        "Connecting threads is not supported yet.",
        400,
      );
    const { config, missing, problems } =
      platform === "threads" ? threads.readiness() : readiness(platform);
    if (missing.length || problems.length)
      throw new MetaOAuthError(
        "META_NOT_CONFIGURED",
        missing.length
          ? `Set ${missing.join(", ")} in CRM → Settings → Environment and restart the backend.`
          : problems.join(" "),
        503,
        { missing, problems },
      );
    const state = crypto.randomBytes(32).toString("base64url");
    const expiresAt = new Date(now().getTime() + STATE_TTL_MS);
    await State.create({
      stateHash: sha256(state),
      platform,
      createdBy: userId || null,
      returnOrigin: safeReturnOrigin(returnTo),
      expiresAt,
    });
    if (platform === "threads") {
      line("info", { event: "authorize", platform });
      return { authorizeUrl: threads.authorizeUrl(state), expiresAt };
    }
    const url = new URL(`${DIALOG_ORIGIN}/${version()}/dialog/oauth`);
    url.searchParams.set("client_id", config.appId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("config_id", config.configId);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("override_default_response_type", "true");
    line("info", { event: "authorize", platform });
    return { authorizeUrl: url.toString(), expiresAt };
  };

  // Atomically marks the state used. Distinguishes unknown / expired /
  // already used so the CRM can say what happened.
  const consumeState = async (state) => {
    if (typeof state !== "string" || state.length < 20 || state.length > 200)
      return { error: "invalid_state" };
    const stateHash = sha256(state);
    const at = now();
    const doc = await State.findOneAndUpdate(
      { stateHash, usedAt: null, expiresAt: { $gt: at } },
      { $set: { usedAt: at } },
      { new: true },
    );
    if (doc) return { doc };
    const existing = await State.findOne({ stateHash });
    if (!existing) return { error: "invalid_state" };
    return {
      error: existing.usedAt ? "replayed_state" : "expired_state",
      origin: existing.returnOrigin,
    };
  };

  // debug_token with the app access token (app id|secret, server side only).
  const inspectToken = async (token, config) => {
    const info = await graphGet("debug_token", {
      input_token: token,
      access_token: `${config.appId}|${config.appSecret}`,
    });
    return info?.data || {};
  };

  const readAccount = async (token, accountId) => {
    const account = await graphGet(accountId, { fields: "id,username" }, token);
    return { id: String(account.id || ""), username: account.username || "" };
  };

  // Every check a new token must pass before it may replace the stored one.
  const validateInstagramToken = async (token, { config, instagram }) => {
    const info = await inspectToken(token, config).catch((error) => {
      // Meta's own reason (redacted), e.g. "Invalid OAuth access token -
      // Cannot parse access token" for an Instagram-Login (IGAA…) token.
      const why = error?.message ? ` Meta: ${redact(error.message)}` : "";
      const code = error?.graphCode ? ` (code ${error.graphCode})` : "";
      throw new MetaOAuthError(
        "token_invalid",
        `Meta could not check it.${why}${code}`,
      );
    });
    if (info.is_valid !== true)
      throw new MetaOAuthError("token_invalid", "Meta says it isn't valid.");
    if (String(info.app_id || "") !== String(config.appId))
      throw new MetaOAuthError(
        "token_wrong_app",
        "The token belongs to another Meta app.",
      );
    const expiresAt = toDate(info.expires_at);
    if (
      expiresAt &&
      expiresAt.getTime() < now().getTime() + MIN_TOKEN_LIFETIME_MS
    )
      throw new MetaOAuthError(
        "token_expiring",
        "The token expires within a day.",
      );
    const scopes = Array.isArray(info.scopes) ? info.scopes.map(String) : [];
    const missing = PLATFORMS.instagram.requiredScopes.filter(
      (scope) => !scopes.includes(scope),
    );
    if (missing.length)
      throw new MetaOAuthError(
        "missing_permissions",
        `Missing permissions: ${missing.join(", ")}.`,
      );
    let account;
    try {
      account = await readAccount(token, instagram.userId);
    } catch {
      throw new MetaOAuthError(
        "wrong_account",
        "The token can't access the configured Instagram account.",
      );
    }
    const wantUsername = getConfig().instagram?.username;
    if (
      account.id !== instagram.userId ||
      (wantUsername &&
        account.username.toLowerCase() !== wantUsername.toLowerCase())
    )
      throw new MetaOAuthError(
        "wrong_account",
        "The token is for a different Instagram account.",
      );
    return {
      account,
      tokenType: info.type ? String(info.type) : null,
      expiresAt,
      dataAccessExpiresAt: toDate(info.data_access_expires_at),
      scopes,
    };
  };

  const recordAttempt = async (platform, reason) => {
    try {
      await Connection.updateOne(
        { platform },
        {
          $set: { lastAttemptAt: now(), lastAttemptError: reason },
          $setOnInsert: { platform },
        },
        { upsert: true },
      );
    } catch (error) {
      line("warn", { event: "record_failed", message: redact(error?.message) });
    }
  };

  const handleCallback = async (query = {}) => {
    const fail = async (origin, reason, platform = "instagram", detail) => {
      line("warn", {
        event: "callback_failed",
        platform,
        reason,
        ...(detail ? { detail: redact(detail) } : {}),
      });
      if (
        !["invalid_state", "expired_state", "replayed_state"].includes(reason)
      )
        await recordAttempt(
          platform,
          detail ? `${reason}: ${redact(detail)}` : reason,
        );
      return {
        location: crmReturnUrl(origin, {
          meta: "error",
          reason,
          ...(platform !== "instagram" ? { platform } : {}),
        }),
      };
    };

    let consumed;
    try {
      consumed = await consumeState(query.state);
    } catch (error) {
      return fail(null, "unexpected", "instagram", error?.message);
    }
    if (consumed.error) return fail(consumed.origin, consumed.error);
    const { doc } = consumed;
    const origin = doc.returnOrigin;
    const platform = doc.platform;

    if (query.error)
      return fail(
        origin,
        query.error === "access_denied" ? "denied" : "authorization_failed",
        platform,
        query.error_reason || query.error,
      );
    if (typeof query.code !== "string" || !query.code)
      return fail(origin, "missing_code", platform);
    if (!Object.hasOwn(PLATFORMS, platform))
      return fail(origin, "unexpected", platform, "unknown platform");

    if (platform === "threads") {
      if (!threads)
        return fail(origin, "unexpected", platform, "threads not wired");
      const threadsReady = threads.readiness();
      if (threadsReady.missing.length || threadsReady.problems.length)
        return fail(origin, "not_configured", platform);
      try {
        await threads.completeCallback({
          code: query.code,
          createdBy: doc.createdBy || null,
        });
      } catch (error) {
        const reason =
          error instanceof ThreadsAuthError &&
          CALLBACK_REASONS.includes(error.code)
            ? error.code
            : "unexpected";
        return fail(origin, reason, platform, error?.message);
      }
      line("info", { event: "connected", platform });
      return {
        location: crmReturnUrl(origin, { meta: "connected", platform }),
      };
    }

    const ready = readiness(platform);
    if (ready.missing.length || ready.problems.length)
      return fail(origin, "not_configured", platform);

    let token;
    try {
      const exchanged = await graphGet("oauth/access_token", {
        client_id: ready.config.appId,
        client_secret: ready.config.appSecret,
        redirect_uri: ready.config.redirectUri,
        code: query.code,
      });
      token = String(exchanged.access_token || "");
      if (!token) throw new GraphCallError({ message: "No access token" });
    } catch (error) {
      // 100/36007: the code expired; 100/36009: the code was already used.
      const expired =
        error?.graphSubcode === 36007 ||
        error?.graphSubcode === 36009 ||
        /expired|been used/i.test(error?.message || "");
      return fail(
        origin,
        expired ? "code_expired" : "exchange_failed",
        platform,
        error?.message,
      );
    }

    let checked;
    try {
      checked = await validateInstagramToken(token, ready);
    } catch (error) {
      const reason = CALLBACK_REASONS.includes(error?.code)
        ? error.code
        : "unexpected";
      return fail(origin, reason, platform, error?.message);
    }

    try {
      await envStore.set(
        PLATFORMS[platform].tokenKey,
        { value: token, secret: true },
        doc.createdBy || null,
      );
    } catch (error) {
      return fail(origin, "store_failed", platform, error?.message);
    }

    const at = now();
    try {
      await Connection.updateOne(
        { platform },
        {
          $set: {
            accountId: checked.account.id,
            username: checked.account.username || null,
            tokenType: checked.tokenType,
            expiresAt: checked.expiresAt,
            dataAccessExpiresAt: checked.dataAccessExpiresAt,
            scopes: checked.scopes,
            tokenFingerprint: tokenFingerprint(token),
            connectedAt: at,
            connectedBy: doc.createdBy || null,
            lastCheckedAt: at,
            lastCheckOk: true,
            lastSuccessAt: at,
            lastError: null,
            lastAttemptAt: at,
            lastAttemptError: null,
          },
          $setOnInsert: { platform },
        },
        { upsert: true },
      );
    } catch (error) {
      // The token is stored; only the status row failed.
      line("warn", { event: "record_failed", message: redact(error?.message) });
    }
    line("info", {
      event: "connected",
      platform,
      accountId: checked.account.id,
      tokenType: checked.tokenType,
      neverExpires: !checked.expiresAt,
    });
    return { location: crmReturnUrl(origin, { meta: "connected" }) };
  };

  const currentToken = () =>
    String(getInstagramConfig().accessToken || "").trim();

  const view = (doc) => ({
    accountId: doc?.accountId || null,
    username: doc?.username || null,
    tokenType: doc?.tokenType || null,
    expiresAt: doc?.expiresAt || null,
    neverExpires: Boolean(
      doc?.lastCheckOk && doc?.accountId && !doc?.expiresAt,
    ),
    dataAccessExpiresAt: doc?.dataAccessExpiresAt || null,
    scopes: doc?.scopes || [],
    tokenFingerprint: doc?.tokenFingerprint || null,
    connectedAt: doc?.connectedAt || null,
    lastCheckedAt: doc?.lastCheckedAt || null,
    lastCheckOk: doc?.lastCheckOk ?? null,
    lastSuccessAt: doc?.lastSuccessAt || null,
    lastError: doc?.lastError || null,
    lastAttemptAt: doc?.lastAttemptAt || null,
    lastAttemptError: doc?.lastAttemptError || null,
  });

  const status = async (platform = "instagram") => {
    if (platform === "threads") {
      if (!threads)
        throw new MetaOAuthError(
          "UNSUPPORTED_PLATFORM",
          "Threads is not supported yet.",
          400,
        );
      return threads.status();
    }
    const { config, instagram, missing, problems } = readiness(platform);
    const doc = await Connection.findOne({ platform });
    const token = currentToken();
    const fingerprint = tokenFingerprint(token);
    return {
      platform,
      ready: !missing.length && !problems.length,
      missing,
      problems,
      appId: config.appId,
      redirectUri: config.redirectUri,
      configuredAccountId: instagram.userId || null,
      configuredUsername: config.instagram?.username || null,
      tokenStored: Boolean(token),
      currentTokenFingerprint: fingerprint,
      restartRequired: Boolean(token) && fingerprint !== startupFingerprint,
      connection: doc ? view(doc) : null,
    };
  };

  // Checks the stored token against Meta now (same checks as a new one).
  const test = async (platform = "instagram") => {
    if (platform === "threads") {
      if (!threads)
        throw new MetaOAuthError(
          "UNSUPPORTED_PLATFORM",
          "Threads is not supported yet.",
          400,
        );
      try {
        return await threads.test();
      } catch (error) {
        if (error instanceof ThreadsAuthError)
          throw new MetaOAuthError(error.code, error.message, error.status);
        throw error;
      }
    }
    const ready = readiness(platform);
    const token = currentToken();
    if (!token)
      throw new MetaOAuthError(
        "NOT_CONNECTED",
        "No Instagram token is stored yet. Use Connect Instagram.",
        409,
      );
    if (!ready.config.appId || !ready.config.appSecret)
      throw new MetaOAuthError(
        "META_NOT_CONFIGURED",
        "Set META_APP_ID and META_APP_SECRET to test the connection.",
        503,
        { missing: ready.missing },
      );
    const at = now();
    try {
      const checked = await validateInstagramToken(token, ready);
      await Connection.updateOne(
        { platform },
        {
          $set: {
            accountId: checked.account.id,
            username: checked.account.username || null,
            tokenType: checked.tokenType,
            expiresAt: checked.expiresAt,
            dataAccessExpiresAt: checked.dataAccessExpiresAt,
            scopes: checked.scopes,
            tokenFingerprint: tokenFingerprint(token),
            lastCheckedAt: at,
            lastCheckOk: true,
            lastSuccessAt: at,
            lastError: null,
          },
          $setOnInsert: { platform },
        },
        { upsert: true },
      );
      line("info", { event: "test_ok", platform });
    } catch (error) {
      const message =
        error instanceof MetaOAuthError
          ? `${error.code}: ${error.message}`
          : "unexpected: the check failed";
      await Connection.updateOne(
        { platform },
        {
          $set: {
            lastCheckedAt: at,
            lastCheckOk: false,
            lastError: redact(message),
          },
          $setOnInsert: { platform },
        },
        { upsert: true },
      );
      line("warn", { event: "test_failed", platform, reason: error?.code });
    }
    return status(platform);
  };

  // Threads token renewal on demand (Renew now in the CRM).
  const renew = async (platform = "threads", { actorId } = {}) => {
    if (platform !== "threads" || !threads)
      throw new MetaOAuthError(
        "UNSUPPORTED_PLATFORM",
        "Only the Threads token is renewed here.",
        400,
      );
    const result = await threads.renew({ force: true, actorId });
    return { result, status: await threads.status() };
  };

  return { authorize, handleCallback, status, test, renew, consumeState };
};
