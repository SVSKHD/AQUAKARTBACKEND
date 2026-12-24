# YouTube Shorts

YouTube is the third social destination, next to Instagram and Threads. A Reel's video is uploaded to the connected YouTube channel as a Short. The upload uses the YouTube Data API v3 resumable protocol, and YouTube is tracked on its own state (`post.youtube`). It reuses the existing pipeline:

- **The same post:** one Reel post can go to Instagram, Threads and YouTube.
- **The same MP4:** the stored video Instagram and Threads publish. For a pre-branded MCP upload, that is the file as sent, with no CRM overlay and no re-encoding.
- **The same approval and automatic publishing:** manual approval in the CRM, or `publishMode: auto_now` / `auto_scheduled` by a trusted MCP client holding `social:autopublish`, while the master switch is on.
- **The same job:** `social-scheduled-publish` runs every minute. No new job, schedule or worker.

Code:

| File                              | What it does                                                       |
| --------------------------------- | ------------------------------------------------------------------ |
| `src/social/youtube/config.js`    | Env vars, scopes, endpoints                                        |
| `src/social/youtube/api.js`       | Google OAuth and YouTube HTTP calls, error codes                   |
| `src/social/youtube/auth.js`      | Connect, refresh, status, disconnect                               |
| `src/social/youtube/metadata.js`  | Title, description, tags, category, language, privacy, disclosures |
| `src/social/youtube/publisher.js` | Upload, resume, processing, retries                                |
| `src/routes/socialYoutube.js`     | OAuth and connection routes                                        |

## Configuration

Set these in CRM → Settings → Environment (aqua-env, encrypted). Never commit them.

| Variable                | Value                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `YOUTUBE_CLIENT_ID`     | OAuth client (Web application) id from Google Cloud                                                       |
| `YOUTUBE_CLIENT_SECRET` | its secret. Server only; never in a response, log or the CRM bundle                                       |
| `YOUTUBE_REDIRECT_URI`  | `https://api.aquakart.co.in/v1/social/youtube/callback`. Must be an authorised redirect URI of the client |
| `YOUTUBE_REFRESH_TOKEN` | written by **Connect YouTube** (secret). Don't set it by hand                                             |
| `YOUTUBE_CHANNEL_ID`    | optional: refuse any other channel                                                                        |
| `YOUTUBE_ENABLED`       | optional: `false` stops YouTube publishing                                                                |

Restart the backend after setting the client id, secret and redirect URI.

## Google requirements (checked against Google's docs, 2026-12)

- **Scopes:**
  - `https://www.googleapis.com/auth/youtube.upload` (upload);
  - `https://www.googleapis.com/auth/youtube.readonly` (channel and video status).

  Both are requested with `access_type=offline` and `prompt=consent`, so Google returns a refresh token.

- **OAuth consent screen:**
  - while its publishing status is **Testing**, refresh tokens expire after **7 days**. Publish the app (In production) before relying on it.
  - `youtube.upload` is a sensitive scope. Until the app is verified, Google shows an "unverified app" warning on Connect.
- **Refresh tokens stop working when:**
  - the channel owner revokes access;
  - they are unused for 6 months;
  - more than 100 refresh tokens exist for the same Google account and client (the oldest is invalidated).

  The server then reports `needs_reconnect`, and uploads fail with `YOUTUBE_RECONNECT_REQUIRED` until someone connects again.

- **Upload quota:** the videos.insert page says each upload uses 1 unit from a separate upload bucket, with a default of 100 uploads a day per project. `YOUTUBE_QUOTA_EXCEEDED` waits an hour and retries.
- **Unverified API projects:** the Videos resource page says uploads from unverified projects are not restricted to private viewing. Older Google policy locked them to private until an API compliance audit. Confirm with the live private test below before posting publicly, and request the audit if public uploads stay private.
- **Shorts:** YouTube treats square or vertical videos up to 3 minutes as Shorts. Aquakart Reels are 9:16 and at most 90 seconds.
- **Metadata limits:**
  - title ≤ 100 characters;
  - description ≤ 5000 characters;
  - title and description may not contain `<` or `>`;
  - tags ≤ 500 characters in total.

  These are checked before anything is sent.

- **Disclosures:**
  - `status.selfDeclaredMadeForKids` is the audience (default `false`);
  - `status.containsSyntheticMedia` discloses realistic altered or synthetic content. It defaults to `true` for imported (MCP) Reels, which carry an AI voice and generated visuals; change it per post when that isn't true.

## Connecting (CRM → Social Posts → YouTube)

| Route                                | Permission                        | What it does                                                                                                                                       |
| ------------------------------------ | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/social/youtube/authorize`   | `settings.manage`                 | Google consent URL. The state is single-use, 10 minutes, stored as a SHA-256                                                                       |
| `GET /v1/social/youtube/callback`    | public, before the request logger | Exchanges the code, checks the scopes and channel, stores the refresh token, back to the CRM with `meta=connected\|error&platform=youtube&reason=` |
| `GET /v1/social/youtube/status`      | `settings.read`                   | Channel name, handle, picture, health, last check                                                                                                  |
| `POST /v1/social/youtube/test`       | `settings.manage`                 | Refreshes and reads the channel                                                                                                                    |
| `POST /v1/social/youtube/disconnect` | `settings.manage`                 | Revokes at Google and removes the token                                                                                                            |

Health is one of:

- `connected`
- `unchecked`
- `needs_reconnect`
- `error`
- `not_connected`
- `not_configured`

Access tokens live in memory and are refreshed a minute before they expire.

## Per post

- **Destinations:** `platforms` holds any combination of `instagram`, `threads` and `youtube`. Without `instagram`, a Reel skips the Instagram publish and its Story (Threads / YouTube only). Older posts, Facebook-only ones included, publish to Instagram as before.
- **The YouTube tick:** `youtubeOnPublish` is true or false; null means "follow `platforms`". YouTube takes Reels only.
- **Metadata:** `youtubeMeta` holds `title`, `description`, `tags`, `categoryId`, `language`, `audioLanguage`, `privacy`, `madeForKids`, `containsSyntheticMedia` and `notifySubscribers`. Unset fields use these defaults:

  | Field           | Default                        |
  | --------------- | ------------------------------ |
  | title           | the post title                 |
  | description     | the caption                    |
  | tags            | the caption's hashtags         |
  | category        | 26 (Howto & Style)             |
  | language        | the Reel's language, else `te` |
  | privacy         | `private`                      |
  | made for kids   | not                            |
  | synthetic media | disclosed for imports          |

  CRM route: `PUT /v1/crm/social-posts/:id/youtube` (`social.manage`). It is refused once the upload has started.

- **Status:** `post.youtube` has `state`, `videoId`, `url` (`https://www.youtube.com/shorts/<id>`), `privacy`, `uploadStatus`, `processingStatus`, `attempts`, `nextAttemptAt` and `lastError`. The upload session URL is never shown.
- **Retry and skip:**
  - `POST /v1/crm/social-posts/:id/youtube/retry` and `/skip` (`social.review` + `instagram.publish`);
  - MCP `aquakart_retry_youtube` (`instagram:publish`).

## How it publishes (never twice)

1. **Queued** (`pending`) when the publish run starts, before the Instagram step. A failed Instagram publish doesn't stop YouTube. It is queued only once.
2. **Upload:** the stored MP4 is read and sent unchanged.
   - The resumable session URL is saved before any byte is sent.
   - A retry asks that session where it stands and sends only what is missing; a finished session returns the video.
   - An expired session that never finished starts a new one.
3. The video id is saved as soon as YouTube returns it. From then on the post is only checked (videos.list), never uploaded again.
4. **Published:** when YouTube reports `uploadStatus: processed`.
   - Still processing: `processing`, checked every 2 minutes.
   - Rejected or failed processing: `failed` with YouTube's reason. A retry then uploads it as a new video.
5. **Retries:**
   - Timeouts, 5xx, 429 and quota are retried: backoff of 2^n minutes up to 30, quota 1 hour, at most 6 attempts.
   - Everything else fails at once and notifies the CRM bell and Discord ("Instagram and Threads are not affected").
6. **Cleanup:** the media cleanup waits until YouTube is `published` or `skipped`.

Instagram and Threads never read or change `post.youtube`, and YouTube never changes them.

## MCP (Claude)

There are no new keys or login for Claude. It uses the same OAuth client, scopes and permissions:

| Scope                | Permission           | Used for                                                   |
| -------------------- | -------------------- | ---------------------------------------------------------- |
| `social:upload`      | —                    | the upload                                                 |
| `social:write`       | —                    | the draft                                                  |
| `social:autopublish` | `social.autopublish` | publishing without approval, while the master switch is on |
| `instagram:publish`  | —                    | `aquakart_retry_youtube`                                   |

The flow:

1. `aquakart_get_social_connections`: is YouTube connected (`youtube.connected`, `health`, channel)?
2. `aquakart_create_reel_upload` with `preBranded: true`, then PUT the MP4.
3. `aquakart_get_reel_upload` until `ready`.
4. `aquakart_create_reel_draft` with `platforms: ["instagram","threads","youtube"]` (any subset), `youtube: { title, description, tags, language: "te", privacy, madeForKids, containsSyntheticMedia }` and `publishMode: "auto_now"`.

   It is refused before a draft exists when YouTube is selected but not connected (`YOUTUBE_NOT_CONNECTED`), when the scope is missing (`INSUFFICIENT_SCOPE`) or when the switch is off (`AUTO_PUBLISH_DISABLED`).

5. `aquakart_get_social_draft`: `publishing.instagram`, `threads`, `youtube.state` and `youtube.url`.
6. `aquakart_retry_youtube` after a YouTube failure.

`aquakart_update_social_draft` takes the same `platforms` and `youtube` before publishing.

## Live end-to-end test (after Connect YouTube)

Run once, with a private video:

1. Connect YouTube in the CRM. The panel shows the channel name and picture, with health connected.
2. Upload one pre-branded test Reel through MCP with `platforms: ["youtube"]` and `youtube.privacy: "private"`. Approve it in the CRM, or use `auto_now` while the switch is on.
3. Check `post.youtube.state = published`, then open the link (private: visible only to the channel owner).
4. Delete the test video in YouTube Studio.

Don't use `public` for tests.

## Deploy and rollback

- **Deploy:**
  1. Set the client id, secret and redirect URI.
  2. Restart the backend.
  3. Click Connect YouTube.

  Nothing is uploaded until a post selects YouTube.

- **Stop:** `YOUTUBE_ENABLED=false`, or Disconnect. Pending uploads fail with a clear code; Instagram and Threads continue.
- **Rollback:** older code ignores `post.youtube`, `youtubeMeta` and `youtubeOnPublish`. Posts listing only `youtube` / `threads` would publish to Instagram on older code, so cancel them before rolling back.
