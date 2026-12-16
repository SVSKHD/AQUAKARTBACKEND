# Meta OAuth: Connect Instagram

Lets an admin connect (or reconnect) the Aquakart Instagram account from the
CRM through Meta's Facebook Login for Business with the configuration
`META_CONFIG_ID` (system-user access token). The new token replaces
`INSTAGRAM_ACCESS_TOKEN` only after it passes every check. The webhook
(`docs/SOCIAL_META_WEBHOOK.md`) is unchanged.

Code: `src/routes/socialMetaOAuth.js`, `src/social/meta/oauth.js`,
`src/models/social/{metaOAuthState,socialConnection}.js`,
`src/docs/socialMetaOAuth.js`. Tests: `test/socialMetaOAuth.test.js`.

## Endpoints

| Method | Path                        | Auth              | What                                                                           |
| ------ | --------------------------- | ----------------- | ------------------------------------------------------------------------------ |
| GET    | `/v1/social/meta/authorize` | `settings.manage` | New single-use state; returns `{ authorizeUrl }` (JSON) or 302 to Meta         |
| GET    | `/v1/social/meta/callback`  | public (Meta)     | `META_REDIRECT_URI`. Validates, exchanges, checks, stores; 302 back to the CRM |
| GET    | `/v1/social/meta/status`    | `settings.read`   | Connection status (no tokens)                                                  |
| POST   | `/v1/social/meta/test`      | `settings.manage` | Re-checks the stored token against Meta; records last check / last success     |

The CRM sends a Bearer token, which a browser redirect can't carry, so it
calls `/authorize?format=json` and then navigates to `authorizeUrl`.
Opening `/authorize` with a Bearer header and `Accept: text/html` redirects
directly.

`/callback` is mounted before CORS and the request logger (like the
webhook), so `?code&state` never reach access logs. It sets
`Referrer-Policy: no-referrer` and `Cache-Control: no-store`.

## Flow

1. **Authorize.** 32 random bytes (base64url) as state; only its SHA-256 is
   stored in `meta_oauth_states` with the platform, the admin and the CRM
   origin (`returnTo` or the request Origin, allowed: admin.aquakart.co.in,
   localhost:4000/5173/3000; anything else → admin.aquakart.co.in). Valid
   10 minutes. URL:
   `https://www.facebook.com/<ver>/dialog/oauth?client_id=META_APP_ID&redirect_uri=META_REDIRECT_URI&state=…&config_id=META_CONFIG_ID&response_type=code&override_default_response_type=true`
   (`<ver>` = `INSTAGRAM_GRAPH_API_VERSION`, default v26.0).
2. **State.** Consumed atomically (`usedAt`); unknown → `invalid_state`,
   used → `replayed_state`, past expiry → `expired_state`. Rows are deleted
   a day after expiry (TTL), so recent replays are still recognised.
3. **Denial.** `?error=access_denied` → `denied` (other errors:
   `authorization_failed`). No Meta call is made.
4. **Exchange.** `GET https://graph.facebook.com/<ver>/oauth/access_token`
   with client_id, client_secret, redirect_uri, code. Subcode 36007/36009 or
   "expired/been used" → `code_expired`; anything else → `exchange_failed`.
5. **Token checks** (`debug_token` with the app token `appId|secret`):
   `is_valid`, `app_id` = `META_APP_ID`, and if `expires_at` > 0 at least a
   day left (0 = never expires, normal for system-user tokens; nothing
   assumes 60 days). `scopes` must include `instagram_basic` and
   `instagram_content_publish`.
6. **Account check.** `GET /<INSTAGRAM_USER_ID>?fields=id,username` with the
   new token must return that id, and the username must equal
   `INSTAGRAM_USERNAME` when set; otherwise `wrong_account`.
7. **Store.** `aquaEnvStore.set("INSTAGRAM_ACCESS_TOKEN", { value, secret:
true })` (AES-GCM, as every aqua-env value). Status in
   `social_connections`: account, username, token type, expiry, data access
   expiry, scopes, a 12-char SHA-256 fingerprint, connected/checked/success
   times. Never the token.
8. **Back to the CRM:**
   `<origin>/dashboard?tab=social-posts&meta=connected` or
   `&meta=error&reason=<code>`. Never a token or code.

Any failure before step 7 leaves the stored token untouched.

## Restart

Publishing (MCP Instagram tools) reads `INSTAGRAM_ACCESS_TOKEN` at startup.
The store also updates `process.env` on the instance that handled the
callback, so Test connection uses the new token at once, but publishing
switches after a backend restart. `status.restartRequired` is true while the
stored token differs from the one loaded at startup.

## Requirements

- `INSTAGRAM_GRAPH_BASE_URL` empty or `https://graph.facebook.com` (tokens
  from Facebook Login don't work on graph.instagram.com). Otherwise
  authorize returns 503 with the problem.
- Settings: `META_APP_ID`, `META_CONFIG_ID`, `META_APP_SECRET`,
  `META_REDIRECT_URI`, `INSTAGRAM_USER_ID` (aqua-env). No new variables.

## Meta dashboard

1. App `1103576422713910` → Facebook Login for Business → Settings → Valid
   OAuth Redirect URIs: `https://api.aquakart.co.in/v1/social/meta/callback`
   (exact). Strict mode on.
2. The configuration `2644057449410965` must use the token type
   "System-user access token" and include the Instagram account and
   permissions `instagram_basic`, `instagram_content_publish` (plus whatever
   else the app needs, e.g. `pages_show_list`, `business_management`).
3. App domains: `aquakart.co.in`.
4. In Development mode only people with a role on the app can connect.

## Adding Facebook / Threads

Add the platform to `PLATFORMS` in `src/social/meta/oauth.js` (required
scopes, aqua-env key) and its account check; the same callback URL is used
(the state records the platform).

## Threads

The same `/authorize`, `/callback`, `/status` and `/test` routes take
`platform=threads` (own app: `THREADS_APP_ID`, `THREADS_APP_SECRET`,
`THREADS_REDIRECT_URI`, `THREADS_ACCESS_TOKEN`), plus `POST /renew`, and the
Deauthorize / Data Deletion callbacks. See [SOCIAL_THREADS.md](SOCIAL_THREADS.md).
The Instagram flow and its return URL are unchanged.
