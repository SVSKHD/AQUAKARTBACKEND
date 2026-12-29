# Threads: connection, token renewal and cross-posting

Posts that staff publish to Instagram (pictures and Reels) can also go to the
connected Aquakart Threads account, with the same picture or video and the same
caption. Threads is tracked separately from Instagram: a Threads failure never
changes the Instagram post, and Instagram is never published again for it.

## Settings (aqua-env, CRM → Settings → Environment)

| Variable               | Purpose                                                                |
| ---------------------- | ---------------------------------------------------------------------- |
| `THREADS_APP_ID`       | Threads app id (Meta app with the Threads use case; not `META_APP_ID`) |
| `THREADS_APP_SECRET`   | Threads app secret: OAuth exchange, token refresh, signed callbacks    |
| `THREADS_REDIRECT_URI` | Must be `https://api.aquakart.co.in/v1/social/meta/callback`           |
| `THREADS_ACCESS_TOKEN` | Long-lived Threads user token (60 days). Renewed automatically         |
| `THREADS_USER_ID`      | Optional. Pins the expected account; other accounts are refused        |
| `THREADS_API_VERSION`  | Optional, default `v1.0`                                               |
| `THREADS_ENABLED`      | Optional, default on; `false` stops Threads publishing                 |

Instagram keeps its own variables (`META_*`, `INSTAGRAM_*`); nothing is shared.
The Threads token is read from `process.env` on every call, so a renewed token
(aqua-env writes it to `process.env` on the instance that renewed it) is used
without a restart. Other instances pick it up at their next restart; the old
token stays valid until its own expiry.

## Meta App Dashboard URLs

| Field (App Dashboard)                                   | URL                                                       |
| ------------------------------------------------------- | --------------------------------------------------------- |
| Threads → Redirect Callback URLs                        | `https://api.aquakart.co.in/v1/social/meta/callback`      |
| Threads → Uninstall (deauthorize) Callback URL          | `https://api.aquakart.co.in/v1/social/meta/deauthorize`   |
| Threads → Delete Callback URL                           | `https://api.aquakart.co.in/v1/social/meta/data-deletion` |
| Facebook Login for Business → Deauthorize callback URL  | `https://api.aquakart.co.in/v1/social/meta/deauthorize`   |
| Facebook Login for Business → Data Deletion Request URL | `https://api.aquakart.co.in/v1/social/meta/data-deletion` |

All three are mounted before the request logger in `app.js` (query strings and
signed requests never reach access logs).

## Connection (src/social/meta/threadsAuth.js)

- **Stored token, no new login.** The publish job runs `verifyIfNeeded()` every
  minute: a token whose fingerprint was never checked (e.g. right after deploy)
  is checked once with `GET /me?fields=id,username` and, when Meta answers it,
  `debug_token` (validity, app id, scopes, expiry). The account id and username
  are recorded on `social_connections` (`platform: "threads"`). A failed check
  is repeated at most every 30 minutes. CRM → Social Posts → Threads → Test
  connection does the same on demand (`POST /v1/social/meta/test`
  `{ platform: "threads" }`).
- **Connect / Reconnect** (`GET /v1/social/meta/authorize?platform=threads`):
  `https://threads.net/oauth/authorize` with `threads_basic,threads_content_publish`.
  The shared callback recognises the platform from the stored state, exchanges
  the code, swaps it for a long-lived token, runs the same checks and only then
  saves `THREADS_ACCESS_TOKEN`. The CRM is sent back with
  `?meta=connected|error&reason=…&platform=threads` (Instagram's return URL has
  no `platform`, unchanged).
- **Renewal.** Job `social-threads-token` (daily 03:17 IST) and
  `POST /v1/social/meta/renew` refresh the token with `th_refresh_token` when it
  has less than 15 days left (or its expiry is unknown). The new token must
  belong to the same account before it replaces the stored one. A lease on the
  connection row keeps two instances from refreshing at once; a failed renewal
  keeps the working token and is tried again after 6 hours. Meta only refreshes
  tokens that are at least 24 hours old and not yet expired: an expired token
  needs Reconnect.
- Tokens are never logged, returned or stored outside aqua-env; only a 12-char
  SHA-256 fingerprint is kept.

Publishing needs `publishReadiness()`: a stored token that passed its check for
this exact fingerprint and a connection that isn't deauthorized.

## Deauthorize and data deletion (src/social/meta/appCallbacks.js)

`signed_request` is verified with HMAC-SHA256 against `META_APP_SECRET` and
`THREADS_APP_SECRET`; the secret that verifies tells which app sent it. Bad
signatures, unknown algorithms and requests older than 24 hours get 400.
Each request is recorded in `meta_app_callbacks` with a SHA-256 hash of the
user id (never the id).

- **Deauthorize, Threads:** the connection for that account is marked
  `deauthorizedAt`; Threads publishing stops until someone reconnects. The token
  is not deleted.
- **Deauthorize, Instagram/Facebook Login:** the Facebook user id is app-scoped
  and not stored, so the Instagram connection only gets a note asking staff to
  run Test connection. The Instagram token is not touched.
- **Data deletion:** webhook events sent by that user are deleted; for the
  connected Threads account, `THREADS_ACCESS_TOKEN` is removed from aqua-env and
  the connection's identity fields are cleared. Answers Meta's required
  `{ "url": "…/data-deletion/status?code=AQ…", "confirmation_code": "AQ…" }`.
  The status URL shows an HTML page (JSON with `format=json`).

## Cross-posting (src/social/threadsPublisher.js)

- Blog Automation → Settings `social.threads.crossPost` (default **off**) or the
  post's own tick (`threadsOnPublish`: true / false / null = setting,
  `PUT /v1/crm/social-posts/:id/threads-option`) decides. When the Instagram post
  is published, `afterPublished` queues `post.threads` as `pending` or
  `skipped` (reason `cross_post_off` / `post_tick_off`). Older posts have no
  `threads` and are never sent automatically.
- The minute job `social-scheduled-publish` publishes due Threads posts after the
  Stories: container (`IMAGE` with the post picture, or `VIDEO` with the
  rendered Reel MP4) → wait for `FINISHED` → `threads_publish` → verify with
  `GET /{media-id}` (permalink stored, also on `campaign.threadsMediaId` /
  `threadsPermalink`).
- Reel link: `aquakart.co.in/r/i/<code>` in the caption goes out as
  `aquakart.co.in/r/t/<code>` on Threads, so visits are counted per platform.
- Caption: unchanged up to 500 characters; otherwise the trailing hashtag block
  is dropped first (as many tags as fit are kept), then the text is cut at a
  word with "…" (`threads.text`, `threads.textShortened`).
- Pictures that aren't JPEG/PNG or are over 8 MB get a Cloudinary JPEG delivery
  URL of the same asset (no new upload).
- Never twice: the container id is saved first; a saved media id is only
  verified; a container already `PUBLISHED` without a media id is matched to the
  account's recent posts and becomes `uncertain` if that isn't conclusive.
- States: `pending → publishing → published | failed | uncertain`, or `skipped`.
  Timeouts, Meta outages, rate limits and slow processing retry with backoff
  (up to 6 attempts). Staff: `POST /:id/threads/retry` (failed, uncertain or
  skipped; also "Post to Threads" for a published post never sent) and
  `POST /:id/threads/skip`.
- CRM bell + Discord: "Threads post published" / "Threads post failed".

## Cleanup

`destinationsDone` now also waits for Threads: temporary media (Reel MP4,
automation artwork) is deleted only when `threads.state` is `published` or
`skipped` (or absent, for older posts). Skipping Threads lets cleanup run.

## Tests

`node --test test/socialThreads.test.js` (caption/media limits, token check and
renewal, OAuth through the shared callback, signed callbacks over HTTP,
publisher never-twice rules, cleanup). Meta, MongoDB and aqua-env are fakes.
