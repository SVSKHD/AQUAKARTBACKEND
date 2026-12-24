// YouTube (Shorts) publishing configuration (docs/SOCIAL_YOUTUBE.md).
// Everything is read from process.env on every call: aqua-env (CRM →
// Settings → Environment, encrypted) applies saved values to process.env,
// so a new refresh token is used at once.
//
//   YOUTUBE_CLIENT_ID       OAuth client (Web application) id
//   YOUTUBE_CLIENT_SECRET   its secret (server only, never sent anywhere)
//   YOUTUBE_REDIRECT_URI    https://api.aquakart.co.in/v1/social/youtube/callback
//   YOUTUBE_REFRESH_TOKEN   written by Connect YouTube (secret); never set by hand
//   YOUTUBE_CHANNEL_ID      optional: refuse any other channel
//   YOUTUBE_ENABLED         optional: "false" stops YouTube publishing

export const YOUTUBE_CALLBACK_PATH = "/v1/social/youtube/callback";
export const YOUTUBE_REFRESH_TOKEN_KEY = "YOUTUBE_REFRESH_TOKEN";
export const YOUTUBE_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
]);
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const YOUTUBE_API = "https://www.googleapis.com/youtube/v3";
export const YOUTUBE_UPLOAD_URL =
  "https://www.googleapis.com/upload/youtube/v3/videos";

const clean = (value) => String(value ?? "").trim();
const flag = (value, fallback) => {
  const text = clean(value).toLowerCase();
  if (!text) return fallback;
  return !["false", "0", "no", "off"].includes(text);
};

export const readYoutubeConfig = (env = process.env) => ({
  clientId: clean(env.YOUTUBE_CLIENT_ID) || null,
  clientSecret: clean(env.YOUTUBE_CLIENT_SECRET),
  redirectUri: clean(env.YOUTUBE_REDIRECT_URI) || null,
  refreshToken: clean(env.YOUTUBE_REFRESH_TOKEN),
  expectedChannelId: clean(env.YOUTUBE_CHANNEL_ID) || null,
  enabled: flag(env.YOUTUBE_ENABLED, true),
  requestTimeoutMs: 30000,
});
