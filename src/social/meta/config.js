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
});

// Which platforms are switched on. Unknown platforms are stored but never
// processed until a handler and a switch exist for them.
export const platformEnabled = (config, platform) => {
  if (platform === "instagram") return config.instagram.enabled;
  return false;
};
