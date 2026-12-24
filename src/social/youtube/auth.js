import crypto from "node:crypto";
import { crmReturnUrl, safeReturnOrigin } from "../meta/oauth.js";
import {
  GOOGLE_AUTH_URL,
  YOUTUBE_CALLBACK_PATH,
  YOUTUBE_REFRESH_TOKEN_KEY,
  YOUTUBE_SCOPES,
} from "./config.js";
import { redact } from "./api.js";

// Connect YouTube (Google OAuth 2.0 web-server flow) and the access token
// used for uploads.
//
// - /authorize stores a SHA-256 of a random state (the Meta OAuth state
//   collection, platform "youtube"); the callback consumes it atomically,
//   so a replayed or expired state is refused.
// - access_type=offline + prompt=consent: Google returns a refresh token.
//   Only the refresh token is kept, encrypted in aqua-env
//   (YOUTUBE_REFRESH_TOKEN); access tokens (1 h) live in memory and are
//   refreshed a minute before they expire.
// - invalid_grant (revoked, expired: e.g. 7 days on a "Testing" consent
//   screen) marks the connection as needing a reconnect; publishing waits.
// - The channel (channels.list mine=true) is recorded with its name and
//   picture; YOUTUBE_CHANNEL_ID pins it.
// Tokens, codes and state never reach a response or a log line.

const STATE_TTL_MS = 10 * 60 * 1000;
const EARLY_REFRESH_MS = 60 * 1000;
const PLATFORM = "youtube";

const sha256 = (text) =>
  crypto.createHash("sha256").update(String(text)).digest("hex");
export const tokenFingerprint = (token) =>
  token ? sha256(token).slice(0, 12) : null;

export class YoutubeAuthError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.name = "YoutubeAuthError";
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

export const createYoutubeAuth = ({
  getConfig,
  api,
  Connection,
  State,
  envStore,
  now = () => new Date(),
  log = console,
}) => {
  const line = (level, data) =>
    log[level]?.(JSON.stringify({ scope: "youtube-auth", ...data }));
  let cached = null; // { token, expiresAt, refreshFingerprint }

  const readiness = () => {
    const config = getConfig();
    const missing = [];
    if (!config.clientId) missing.push("YOUTUBE_CLIENT_ID");
    if (!config.clientSecret) missing.push("YOUTUBE_CLIENT_SECRET");
    if (!config.redirectUri) missing.push("YOUTUBE_REDIRECT_URI");
    const problems = [];
    if (config.redirectUri) {
      try {
        const { pathname, protocol, hostname } = new URL(config.redirectUri);
        if (protocol !== "https:" && hostname !== "localhost")
          problems.push("YOUTUBE_REDIRECT_URI must use https.");
        if (pathname !== YOUTUBE_CALLBACK_PATH)
          problems.push(
            `YOUTUBE_REDIRECT_URI should end with ${YOUTUBE_CALLBACK_PATH}.`,
          );
      } catch {
        problems.push("YOUTUBE_REDIRECT_URI is not a valid URL.");
      }
    }
    if (!config.enabled) problems.push("YOUTUBE_ENABLED is off.");
    return { config, missing, problems };
  };

  const record = (fields) =>
    Connection.findOneAndUpdate(
      { platform: PLATFORM },
      { $set: { platform: PLATFORM, ...fields } },
      { upsert: true, new: true },
    );
  const connection = () =>
    Connection.findOne({ platform: PLATFORM })
      .lean()
      .catch(() => null);

  const authorize = async ({ userId, returnTo }) => {
    const { config, missing, problems } = readiness();
    if (missing.length || problems.length)
      throw new YoutubeAuthError(
        "YOUTUBE_NOT_CONFIGURED",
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
      platform: PLATFORM,
      createdBy: userId || null,
      returnOrigin: safeReturnOrigin(returnTo),
      expiresAt,
    });
    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", YOUTUBE_SCOPES.join(" "));
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
    url.searchParams.set("state", state);
    line("info", { event: "authorize" });
    return { authorizeUrl: url.toString(), expiresAt };
  };

  const consumeState = async (state) => {
    if (typeof state !== "string" || state.length < 20 || state.length > 200)
      return { error: "invalid_state" };
    const stateHash = sha256(state);
    const at = now();
    const doc = await State.findOneAndUpdate(
      { stateHash, platform: PLATFORM, usedAt: null, expiresAt: { $gt: at } },
      { $set: { usedAt: at } },
      { new: true },
    );
    if (doc) return { doc };
    const existing = await State.findOne({ stateHash });
    if (!existing || existing.platform !== PLATFORM)
      return { error: "invalid_state" };
    return {
      error: existing.usedAt ? "replayed_state" : "expired_state",
      origin: existing.returnOrigin,
    };
  };

  const scopesOf = (value) =>
    String(value || "")
      .split(/\s+/)
      .filter(Boolean);

  const handleCallback = async (query = {}) => {
    const back = (origin, params) => ({
      location: crmReturnUrl(origin, { ...params, platform: PLATFORM }),
    });
    const fail = async (origin, reason, detail) => {
      line("warn", {
        event: "callback_failed",
        reason,
        ...(detail ? { detail: redact(detail) } : {}),
      });
      if (
        !["invalid_state", "expired_state", "replayed_state"].includes(reason)
      )
        await record({
          lastAttemptAt: now(),
          lastAttemptError: redact(detail ? `${reason}: ${detail}` : reason),
        }).catch(() => {});
      return back(origin, { meta: "error", reason });
    };

    let consumed;
    try {
      consumed = await consumeState(query.state);
    } catch (error) {
      return fail(null, "unexpected", error?.message);
    }
    if (consumed.error) return fail(consumed.origin, consumed.error);
    const { doc } = consumed;
    const origin = doc.returnOrigin;
    if (query.error)
      return fail(
        origin,
        query.error === "access_denied" ? "denied" : "authorization_failed",
        query.error,
      );
    if (typeof query.code !== "string" || !query.code)
      return fail(origin, "missing_code");
    const ready = readiness();
    if (ready.missing.length || ready.problems.length)
      return fail(origin, "not_configured");

    let tokens;
    try {
      tokens = await api.exchangeCode({
        code: query.code,
        redirectUri: ready.config.redirectUri,
      });
    } catch (error) {
      return fail(origin, "exchange_failed", error?.message);
    }
    const refreshToken = String(tokens?.refresh_token || "");
    const accessToken = String(tokens?.access_token || "");
    if (!accessToken) return fail(origin, "exchange_failed", "no access token");
    // Google sends a refresh token only with consent; prompt=consent asks
    // for it every time, so its absence is an error, not "keep the old one".
    if (!refreshToken)
      return fail(origin, "exchange_failed", "no refresh token returned");
    const granted = scopesOf(tokens.scope);
    const missingScopes = YOUTUBE_SCOPES.filter((s) => !granted.includes(s));
    if (granted.length && missingScopes.length)
      return fail(origin, "missing_permissions", missingScopes.join(" "));

    let channel;
    try {
      channel = await api.myChannel(accessToken);
    } catch (error) {
      return fail(origin, "check_failed", error?.message);
    }
    const pinned = ready.config.expectedChannelId;
    if (pinned && channel.id !== pinned) {
      await api.revoke(refreshToken).catch(() => {});
      return fail(origin, "wrong_account", "channel does not match");
    }
    try {
      await envStore.set(
        YOUTUBE_REFRESH_TOKEN_KEY,
        { value: refreshToken, secret: true },
        doc.createdBy || null,
      );
    } catch (error) {
      return fail(origin, "store_failed", error?.message);
    }
    const at = now();
    cached = {
      token: accessToken,
      expiresAt: new Date(
        at.getTime() + Number(tokens.expires_in || 3600) * 1000,
      ),
      refreshFingerprint: tokenFingerprint(refreshToken),
    };
    await record({
      accountId: channel.id,
      username: channel.title,
      displayName: channel.customUrl,
      pictureUrl: channel.thumbnailUrl,
      tokenType: "refresh",
      expiresAt: null,
      scopes: granted.length ? granted : [...YOUTUBE_SCOPES],
      tokenFingerprint: tokenFingerprint(refreshToken),
      connectedAt: at,
      connectedBy: doc.createdBy || null,
      lastCheckedAt: at,
      lastCheckOk: true,
      lastSuccessAt: at,
      lastError: null,
      lastAttemptAt: at,
      lastAttemptError: null,
      deauthorizedAt: null,
      needsReconnect: false,
    }).catch((error) =>
      line("warn", { event: "record_failed", message: redact(error?.message) }),
    );
    line("info", { event: "connected", channelId: channel.id });
    return back(origin, { meta: "connected" });
  };

  // A valid access token (refreshed when needed).
  const accessToken = async () => {
    const config = getConfig();
    if (!config.refreshToken)
      throw Object.assign(
        new YoutubeAuthError(
          "YOUTUBE_NOT_CONNECTED",
          "YouTube isn't connected; connect it in the CRM",
        ),
        { retryable: false },
      );
    const fp = tokenFingerprint(config.refreshToken);
    if (
      cached &&
      cached.refreshFingerprint === fp &&
      cached.expiresAt.getTime() - EARLY_REFRESH_MS > now().getTime()
    )
      return cached.token;
    try {
      const tokens = await api.refresh(config.refreshToken);
      const token = String(tokens?.access_token || "");
      if (!token) throw new Error("no access token");
      cached = {
        token,
        expiresAt: new Date(
          now().getTime() + Number(tokens.expires_in || 3600) * 1000,
        ),
        refreshFingerprint: fp,
      };
      return token;
    } catch (error) {
      if (error?.code === "YOUTUBE_RECONNECT_REQUIRED")
        await record({
          needsReconnect: true,
          lastCheckOk: false,
          lastCheckedAt: now(),
          lastError: "Google refused the refresh token (revoked or expired)",
        }).catch(() => {});
      throw error;
    }
  };

  const test = async () => {
    const at = now();
    try {
      const token = await accessToken();
      const channel = await api.myChannel(token);
      await record({
        accountId: channel.id,
        username: channel.title,
        displayName: channel.customUrl,
        pictureUrl: channel.thumbnailUrl,
        lastCheckedAt: at,
        lastCheckOk: true,
        lastSuccessAt: at,
        lastError: null,
        needsReconnect: false,
      });
    } catch (error) {
      await record({
        lastCheckedAt: at,
        lastCheckOk: false,
        lastError: redact(error?.message || "check failed"),
        ...(error?.code === "YOUTUBE_RECONNECT_REQUIRED"
          ? { needsReconnect: true }
          : {}),
      }).catch(() => {});
    }
    return status();
  };

  const disconnect = async ({ actorId = null } = {}) => {
    const { refreshToken } = getConfig();
    let revoked = false;
    if (refreshToken)
      revoked = await api.revoke(refreshToken).catch(() => false);
    await envStore.remove(YOUTUBE_REFRESH_TOKEN_KEY).catch(() => {});
    delete process.env[YOUTUBE_REFRESH_TOKEN_KEY];
    cached = null;
    await record({
      tokenFingerprint: null,
      scopes: [],
      lastCheckOk: null,
      needsReconnect: false,
      deauthorizedAt: now(),
      lastError: null,
      connectedBy: actorId,
    });
    line("info", { event: "disconnected", revoked });
    return { disconnected: true, revoked, status: await status() };
  };

  const health = (config, conn, ready) => {
    if (ready.missing.length || ready.problems.length) return "not_configured";
    if (!config.refreshToken) return "not_connected";
    if (conn?.needsReconnect) return "needs_reconnect";
    if (conn?.lastCheckOk === false) return "error";
    if (conn?.lastCheckOk === true) return "connected";
    return "unchecked";
  };

  const status = async () => {
    const ready = readiness();
    const conn = await connection();
    const config = ready.config;
    return {
      platform: PLATFORM,
      ready: !ready.missing.length && !ready.problems.length,
      missing: ready.missing,
      problems: ready.problems,
      tokenStored: Boolean(config.refreshToken),
      health: health(config, conn, ready),
      connection: conn
        ? {
            channelId: conn.accountId || null,
            title: conn.username || null,
            handle: conn.displayName || null,
            pictureUrl: conn.pictureUrl || null,
            scopes: conn.scopes || [],
            tokenFingerprint: config.refreshToken
              ? conn.tokenFingerprint
              : null,
            connectedAt: conn.connectedAt || null,
            lastCheckedAt: conn.lastCheckedAt || null,
            lastCheckOk: conn.lastCheckOk ?? null,
            lastError: conn.lastError || null,
            lastAttemptAt: conn.lastAttemptAt || null,
            lastAttemptError: conn.lastAttemptError || null,
            disconnectedAt: conn.deauthorizedAt || null,
            needsReconnect: Boolean(conn.needsReconnect),
          }
        : null,
    };
  };

  // Can a video go to YouTube now? { ok, channelId } or { ok:false, code }.
  const publishReadiness = async () => {
    const ready = readiness();
    if (ready.missing.length || ready.problems.length)
      return {
        ok: false,
        code: "YOUTUBE_NOT_CONFIGURED",
        message: "YouTube isn't configured on the server",
      };
    if (!ready.config.refreshToken)
      return {
        ok: false,
        code: "YOUTUBE_NOT_CONNECTED",
        message: "YouTube isn't connected; connect it in the CRM",
      };
    const conn = await connection();
    if (conn?.needsReconnect)
      return {
        ok: false,
        code: "YOUTUBE_RECONNECT_REQUIRED",
        message: "YouTube access was revoked or expired; connect it again",
      };
    return { ok: true, channelId: conn?.accountId || null };
  };

  return {
    readiness,
    authorize,
    handleCallback,
    accessToken,
    test,
    disconnect,
    status,
    publishReadiness,
  };
};
