# Meta webhook (Instagram)

Receives Meta webhook events for the Aquakart Instagram account
(`aquakart.co.in`, account ID `17841448664063890`, Meta app
`1103576422713910`). Built so Facebook (`object: "page"`) and Threads can be
added without a second endpoint.

Callback URL: `https://api.aquakart.co.in/v1/social/meta/webhook`

## Files

| Path                                    | Role                                                  |
| --------------------------------------- | ----------------------------------------------------- |
| `src/routes/socialMetaWebhook.js`       | GET verification, POST delivery                       |
| `src/social/meta/config.js`             | Settings from `process.env` (aqua-env)                |
| `src/social/meta/signature.js`          | `X-Hub-Signature-256` check                           |
| `src/social/meta/events.js`             | Payload → one event per item, stable `eventKey`       |
| `src/social/meta/processor.js`          | Store once, process after the reply, handler registry |
| `src/models/social/metaWebhookEvent.js` | `meta_webhook_events` collection                      |
| `src/docs/socialMetaWebhook.js`         | Swagger contract                                      |
| `test/socialMetaWebhook.test.js`        | Tests                                                 |

`app.js` keeps `req.rawBody` for this path (same as the WhatsApp webhook)
and mounts the router right after the body parsers: before CORS, the
request logger (`morgan`) and every staff-auth route. Meta calls it without
auth, and the verify token arrives in the query string, so it must not be
written to access logs.

## Settings

Set in **CRM → Settings → Environment** (aqua-env; mark the secrets as
secret). They are read from `process.env`, which aqua-env fills at startup:
**restart the backend after changing them** (a redeploy does this).

| Name                        | Value                                                | Secret  |
| --------------------------- | ---------------------------------------------------- | ------- |
| `META_APP_ID`               | `1103576422713910`                                   | no      |
| `META_CONFIG_ID`            | `2644057449410965`                                   | no      |
| `META_APP_SECRET`           | App Secret (Meta app → App settings → Basic)         | **yes** |
| `META_WEBHOOK_VERIFY_TOKEN` | `openssl rand -hex 32`                               | **yes** |
| `META_REDIRECT_URI`         | `https://api.aquakart.co.in/v1/social/meta/callback` | no      |
| `INSTAGRAM_ACCOUNT_ID`      | `17841448664063890` (empty → `INSTAGRAM_USER_ID`)    | no      |
| `INSTAGRAM_USERNAME`        | `aquakart.co.in`                                     | no      |
| `INSTAGRAM_ENABLED`         | `true` (`false` stores events without processing)    | no      |

`INSTAGRAM_ACCESS_TOKEN` and `INSTAGRAM_USER_ID` already exist for
Instagram publishing (MCP tools); the webhook does not use or change them.
`META_REDIRECT_URI` is recorded for the Meta login flow; the
`/v1/social/meta/callback` route itself is not part of this change.

## GET (verification)

Meta sends `hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`. The
route answers `200` with exactly `hub.challenge` (text/plain) when the token
equals `META_WEBHOOK_VERIFY_TOKEN` (constant-time compare), otherwise `403`.
While the token is not configured every verification is refused.

## POST (events)

1. `X-Hub-Signature-256` must equal `sha256=` + HMAC-SHA256 of the raw body
   with `META_APP_SECRET` (constant-time). Missing/malformed/wrong → `401`.
   No secret configured → `503` (fails closed; nothing is accepted
   unsigned).
2. The body is split into events (`src/social/meta/events.js`): `changes`
   (comments, live_comments, mentions, story_insights, …) and `messaging`
   (message, message_echo, reaction, read, postback, …). Each gets an
   `eventKey`: `instagram:comments:<comment id>`, `instagram:message:<mid>`,
   `instagram:mentions:<comment or media id>`, side events also keyed on
   action/time, anything else a hash of its content.
3. Each event is inserted into `meta_webhook_events` (unique `eventKey`). A
   duplicate key means Meta redelivered it: counted, not stored again.
4. The route answers `200 EVENT_RECEIVED`. If storing fails it answers `500`
   so Meta delivers again later.
5. After the reply, each new event is processed: the handler registered for
   `<platform>:<kind>` runs (it must be idempotent) and the row becomes
   `processed` or `failed`. With no handler, or Instagram switched off, the
   row becomes `ignored`. **No handlers are registered yet**: events are
   stored for later features (auto-replies, CRM leads, …), nothing acts on
   them.

Rows expire after 30 days (TTL on `createdAt`).

Logs are single JSON lines with `scope: "meta-webhook"`: event names,
counts, kinds, keys and error codes only. Message text, usernames, payloads,
the secret and the verify token are never logged.

## Adding a handler or platform

Pass `handlers: { "instagram:comment": async (event) => { … } }` to
`createMetaWebhookProcessor` in `src/routes/socialMetaWebhook.js`. For
Facebook or Threads, add a switch in `platformEnabled` (`config.js`) and
handlers for `facebook:*` / `threads:*`; events for those platforms are
already stored with the right `platform`.

## Meta dashboard

1. Meta app `1103576422713910` → Instagram → Webhooks (or Webhooks →
   Instagram): Callback URL above, Verify token = the value of
   `META_WEBHOOK_VERIFY_TOKEN`. Save: Meta calls GET and must get 200.
2. Subscribe to the fields needed (`comments`, `messages`, `mentions`, …).
3. For messaging fields the Instagram account must have the app connected
   and the needed permissions (`instagram_manage_comments`,
   `instagram_business_manage_messages` / `instagram_manage_messages`)
   approved; in Development mode only app roles' accounts send events.
4. Use "Test" next to a field: a row appears in `meta_webhook_events`.

## Tests

`node --test test/socialMetaWebhook.test.js`: verification pass/fail and
unconfigured, valid/invalid/missing/tampered signatures, 503 without a
secret, duplicate delivery stored and processed once, processing after the
reply, disabled platform and missing handler → ignored, failing handler →
failed, logs free of message text/usernames/secret, event keys for
comments/mentions/messages/reactions/reads and Facebook, and the `app.js`
mount order.
