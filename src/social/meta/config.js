// Meta (Instagram, later Facebook and Threads) webhook settings. Values come
// from process.env, which the "aqua-env" store fills at startup (CRM →
// Settings → Environment, encrypted); a change takes effect after a restart.
// Nothing here is ever logged.

const clean = (value) => String(value ?? "").trim();

const flag = (value, fallback) => {
  const text = clean(value).toLowerCase();
  if (!text) return fallback;
  return !["false", "0", "no", "off"].includes(text);
};

// Threads has its own Meta app (Threads use case): its own app id, secret,
// redirect URI and long-lived user token, all kept apart from Instagram's.
// The account id and username are read from Meta with the token (never
// configured by hand); THREADS_USER_ID only pins the expected account when
// set. The token is read on every call, so a renewal that aqua-env applies to
// process.env is used at once.
export const THREADS_GRAPH_ORIGIN = "https://graph.threads.net";
export const THREADS_AUTH_ORIGIN = "https://threads.net";

export const readThreadsConfig = (env = process.env) => ({
  appId: clean(env.THREADS_APP_ID) || null,
  appSecret: clean(env.THREADS_APP_SECRET),
  redirectUri: clean(env.THREADS_REDIRECT_URI) || null,
  accessToken: clean(env.THREADS_ACCESS_TOKEN),
  expectedUserId: clean(env.THREADS_USER_ID) || null,
  apiVersion: clean(env.THREADS_API_VERSION) || "v1.0",
  enabled: flag(env.THREADS_ENABLED, true),
  requestTimeoutMs: 30000,
});

export const readMetaWebhookConfig = (env = process.env) => ({
  appId: clean(env.META_APP_ID) || null,
  configId: clean(env.META_CONFIG_ID) || null,
  appSecret: clean(env.META_APP_SECRET),
  verifyToken: clean(env.META_WEBHOOK_VERIFY_TOKEN),
  redirectUri: clean(env.META_REDIRECT_URI) || null,
  instagram: {
    // Same account the publishing tools use (INSTAGRAM_USER_ID).
    accountId:
      clean(env.INSTAGRAM_ACCOUNT_ID) || clean(env.INSTAGRAM_USER_ID) || null,
    username: clean(env.INSTAGRAM_USERNAME) || null,
    enabled: flag(env.INSTAGRAM_ENABLED, true),
  },
  threads: readThreadsConfig(env),
});

// Which platforms are switched on. Unknown platforms are stored but never
// processed until a handler and a switch exist for them.
export const platformEnabled = (config, platform) => {
  if (platform === "instagram") return config.instagram.enabled;
  return false;
};
