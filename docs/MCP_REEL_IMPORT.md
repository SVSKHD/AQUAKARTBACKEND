# Finished Reels from MCP clients (external reel import)

An MCP client such as Claude Code renders a finished vertical Reel on its own
machine: animation, voice-over (for example ElevenLabs), subtitles, music and
sound effects. It sends the MP4 to Aquakart through the existing MCP server.
The server checks it, adds the official logo and `aquakart.co.in` unless the
video already carries them (`preBranded`), and puts it in the CRM approval
queue as an unpublished Reel draft, or publishes it automatically when
[automatic publishing](SOCIAL_AUTOPUBLISH.md) is used.

The rest is unchanged:

- the creative engine and the single-picture Reel renderer;
- Instagram and Threads publishing;
- OAuth;
- the CRM approval and scheduling workflow.

An imported video is never replaced by the slideshow renderer and never
rendered again.

Related: [Social drafts](SOCIAL_DRAFTS.md), [Reels and scheduling](SOCIAL_REELS.md),
[Threads](SOCIAL_THREADS.md), [MCP walkthrough](MCP_WALKTHROUGH.md).

## Flow

```
Claude Code                                   api.aquakart.co.in
-----------                                   ------------------
render reel.mp4 locally
aquakart_create_reel_upload {key, bytes, sha256} ─▶ upload record + one-time URL
curl PUT reel.mp4 ─────────────────────────────▶ /v1/mcp/reel-uploads/<token>
  (cut off?  HEAD → Upload-Offset,                 streamed to MCP_REEL_UPLOAD_DIR
   PUT the rest with Content-Range)                (receivedBytes in MongoDB)
                                                   last byte → SHA-256 → "received"
                                                   check (ffprobe) → versions: plain
                                                   (as uploaded when it passes, else
                                                   encoded, no logo) + branded (logo
                                                   overlay) + original → Cloudinary
                                                   video + cover picture → "ready"
aquakart_get_reel_upload (poll) ◀──────────────── status, problems, preview URL
aquakart_create_reel_draft {key, uploadId, ...} ─▶ AquaSocialPost (format reel, draft)
aquakart_get_social_draft ◀────────────────────── post + reel.video + reel.external
                                   CRM: review, overlay on/off, edit caption,
                                   approve, Threads, Publish now / Schedule
                                   (or publishMode auto_*: SOCIAL_AUTOPUBLISH.md)
```

## Tools

| Tool                           | Scopes                           | What it does                                                                                                              |
| ------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `aquakart_create_reel_upload`  | `social:upload`                  | Creates an upload session and returns the upload URL, the size limit and the accepted type.                               |
| `aquakart_get_reel_upload`     | `social:upload`                  | Returns the status, received bytes, the problems found, branding, the overlay state and a preview of the video and cover. |
| `aquakart_create_reel_draft`   | `social:write` + `social:upload` | Creates a Reel draft from a ready upload; `publishMode` auto_* (also `social:autopublish`) publishes it without approval. |
| `aquakart_update_social_draft` | `social:write`                   | Accepts `reelUploadId` to replace the video of an imported Reel, and `publishMode`.                                       |
| `aquakart_get_social_draft`    | `social:read`                    | Now includes `reel.video` and `reel.external`.                                                                            |

**`aquakart_create_reel_upload`**

- Input:
  - `idempotencyKey` (required; one per video file);
  - `bytes` (exact size);
  - `sha256` (recommended);
  - `fileName`;
  - `preBranded` (true when the video already shows the official Aquakart logo: the server adds no logo or website overlay, see below);
  - `replacesPostId` (only to replace an imported Reel's video).
- Returns `upload { uploadId, uploadUrl, method: "PUT", expiresAt, maxBytes, acceptedTypes, status, receivedBytes, … }`, `replayed` and `instructions`. The instructions hold the exact curl commands.
- Calling it again with the same key:
  - if the upload isn't finished, gives a fresh URL for the **same** upload, with the received bytes kept;
  - if the file is already in, returns its status with `uploadUrl: null`.
- The same key for a different size, hash, target or `preBranded` is refused with `IDEMPOTENCY_CONFLICT`.

**`aquakart_get_reel_upload`**

- Input: `{ uploadId }`.
- Status:
  - `pending`;
  - `receiving`;
  - `received` / `processing` (checking and making the versions);
  - `ready`, with `preview.videoUrl` (the video that will be published) and `preview.posterUrl`, plus `overlay { enabled, available, keptAsUploaded, error }`;
  - `failed`, with `error.code`, `error.problems[]` and `validation.source`.
- `next` says what to do. Only the staff member and the client that created the upload can read it.

**`aquakart_create_reel_draft`**

- Input:
  - `idempotencyKey`, `uploadId`, `title` (3–150), `caption` (Instagram rules);
  - optional: `category`, `language`, `scheduledFor` (informational), `threads` (cross-post when published; default is the CRM setting), `shareToFeed` (default true), `notes`, `platforms` (default `["instagram"]`);
  - optional: `publishMode` (`manual` default, `auto_now`, `auto_scheduled`) and `publishAt` (for `auto_scheduled`). See [Automatic publishing](SOCIAL_AUTOPUBLISH.md).
- Returns `post` (the usual social post shape), `alreadyExists`, `publishMode` (`null` for manual, else `{ applied, code?, message? }`), `operationId` and `replayed`.
- Refusals:
  - `REEL_UPLOAD_NOT_READY` (retryable) until the upload is `ready`;
  - `REEL_UPLOAD_FAILED` for a refused file.
- No duplicates. Each of these returns the existing post:
  - the same key;
  - the same upload under another key;
  - the same video file in a new upload (`reel.external.sourceSha256` is unique).
- With `publishMode: "manual"` (the default) it never approves or publishes.

**Replacing a video**

1. Call `aquakart_create_reel_upload { replacesPostId }`, then upload.
2. Call `aquakart_update_social_draft { postId, reelUploadId }`.

This also works on an approved post. The post goes back to `draft`, so the approval is removed, and a planned publish is cancelled. The caption and the rest are kept. A replacement upload can't create a second post.

There is no approve tool. `instagram:publish` isn't needed for this flow and shouldn't be granted to the reel-making client. Publishing without approval is only through `publishMode` with `social:autopublish`.

## Upload URL (HTTP, not a tool)

`PUT /v1/mcp/reel-uploads/{token}` and `HEAD` on the same path. The full contract is in Swagger (MCP group).

The token in the path is the credential, so there is no `Authorization` header. The OAuth token never reaches the shell.

- The token is 32 random bytes, and only its SHA-256 is stored.
- It is never logged: the MCP router answers before the request logger, and the JSON log lines carry the uploadId only.
- 300 requests per 15 minutes per IP.

Whole file:

```bash
curl --fail -sS -X PUT -H "Content-Type: video/mp4" --data-binary @reel.mp4 "$UPLOAD_URL"
```

Resume after an interruption. curl's own `-C` doesn't resume HTTP uploads ("HTTP upload cannot be resumed"), so the rest of the file is sent with an explicit range:

```bash
OFFSET=$(curl -sSI "$UPLOAD_URL" | tr -d '\r' | awk -F': ' 'tolower($1)=="upload-offset"{print $2}')
SIZE=$(stat -c %s reel.mp4)        # macOS: stat -f %z reel.mp4
tail -c +$((OFFSET+1)) reel.mp4 | curl --fail -sS -X PUT -H "Content-Type: video/mp4" \
  -H "Content-Range: bytes $OFFSET-$((SIZE-1))/$SIZE" -T - "$UPLOAD_URL"
```

- `HEAD` returns `Upload-Offset`, `Upload-Length` and `Upload-Status`.
- `PUT` with a range returns 200 with the new offset, or 201 when the file is complete. Re-sending a completed file returns `alreadyComplete` and changes nothing.
- Errors:
  - 409 `OFFSET_MISMATCH` (the right offset is in `Upload-Offset`);
  - 409 `UPLOAD_IN_PROGRESS` (another writer);
  - 410 `UPLOAD_EXPIRED` (get a new URL with the same key; bytes are kept);
  - 413 `RANGE_TOO_LONG`;
  - 415 for a type that isn't `video/mp4` or `application/octet-stream`;
  - 422 `CHECKSUM_MISMATCH` (the bytes are discarded; send the whole file again).
- The bytes on disk are the source of truth. After a crash, `receivedBytes` is corrected from the temp file's size.

## What the server checks and changes

**Check of the file as sent** (`checkSourceProbe`, `src/social/reels/externalReel.js`). A failure sets `failed` with `VIDEO_INVALID` and the problems listed. Requirements:

- an MP4 container (MOV is refused) with H.264 video;
- upright: a rotation flag is refused;
- vertical 9:16 within 1%, from 720×1280 to 2160×3840 (1080×1920 recommended);
- 23–60 fps;
- 3 seconds to `MCP_REEL_MAX_SECONDS` (default 90);
- at most `MCP_REEL_MAX_BYTES` (default 100 MB).

Audio is optional: a silent Reel is fine.

**Branding overlay** (`composeBrandOverlay`). Each ready upload has up to three stored versions (`variants`):

| Version    | What it is                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `original` | The file exactly as uploaded, kept unchanged.                                                                                                    |
| `plain`    | Publishable without the server's overlay: the original itself when it already passes the Reels checks (`asIs`), else encoded with nothing added. |
| `branded`  | With the official logo + `aquakart.co.in` burned in.                                                                                             |

- `preBranded: true` (Claude's videos made with the real logo file): the video in use is `plain`, so nothing is added on top of the client's own branding, captions, audio and animation. A file that already passes the Reels checks (1080×1920, H.264 High ≤ 4.1, 30 fps, AAC 48 kHz or silent, fast start, keyframes ≤ 5 s) is published byte for byte. The `branded` version is made too when possible, so staff can switch the overlay on.
- Default (`preBranded` false): the video in use is `branded`, and the branded version is required: if it can't be made, nothing is stored. `plain` is made too when possible, so staff can switch the overlay off.
- A version that couldn't be made only disables that side of the CRM switch (`overlay.error`, `OVERLAY_UNAVAILABLE`); the upload is still ready.

The overlay itself:

- The logo is the real file from Blog Automation → Settings → `images.logo.whiteUrl`, falling back to the official white logo (`MCP_BRAND_LOGO_WHITE_URL`). It is downloaded from Aquakart's Cloudinary, cached for an hour and never generated.
- It is scaled to `images.logo.widthPercent` of the width (default 16%) with its proportions and colours kept.
- `aquakart.co.in` (Inter SemiBold) goes under it.
- Both sit on a translucent navy plate at the top left of the Reels safe area: x ≥ 64, y ≥ 250, clear of the right 160 px and bottom 420 px.
- The overlay covers every frame.
- A logo that can't be loaded gives `BRANDING_UNAVAILABLE`, retried twice before the upload fails.
- Never send a video with an AI-drawn Aquakart logo. Either leave the logo out and let the server add the real one, or use the real file from `aquakart_get_brand_assets` and set `preBranded: true`.

**Encode** (`buildBrandArgs`):

- Video: scaled to 1080×1920, 30 fps CFR, the Reels "standard" profile (H.264 High 4.1, CRF 20, at most 6 Mb/s, closed 2 s GOP, BT.709), fast start, no edit list. The branded version is always encoded (the logo is burned in); the plain version only when the file doesn't already pass the checks.
- Audio: copied untouched when it already meets Meta's spec (AAC-LC, 48 kHz, 1–2 channels, ≤ 128 kb/s, same length as the video). Otherwise it's encoded to AAC-LC 48 kHz stereo at 128 kb/s. This is the case for an ElevenLabs MP3 or 44.1 kHz narration, for example.
- Source metadata (software, location) is dropped.

**Check of the result**: the same `checkReelProbe` as rendered Reels (codec, profile, level, pixel format, frame rate, keyframes ≤ 5 s, fast start, size). Loudness is recorded but doesn't block: a silent Reel is allowed.

**Storage**:

- Each version goes to `aquakart/social-reels/reel_<postId>_<hash16>`. The post id is reserved when the upload is created, so the social media cleanup recognises the owner; it keeps every version while the post needs them and removes them all after it is published and verified.
- The cover is a frame at about 1 second, stored as a poster (AquaMcpMedia) and used as `post.media`.

## The CRM draft

- `format: "reel"` and `status: "draft"`.
- `reel.render` is `ready` with the video in use, so `checks.problems` is empty and `publishBlockers` only waits for approval.
- `reel.external`: `uploadId`, `sourceSha256`, `category`, `language`, `client`, `importedAt`, `replacedAt`, `audio` (copy, transcode or none), `branding`, `source`, `preBranded`, `overlay { enabled, available, error, changedAt }`, `variants { original, plain, branded, keptAsUploaded }`.
- **Overlay switch** (CRM drawer, `PUT /v1/crm/social-posts/:id/reel/overlay { enabled, expectedRevision }`, `social.manage`): switches the video in use between `plain` and `branded`. Nothing is rendered again. The preview is the video in use, which is what gets published. An approved or scheduled post goes back to draft (the published video changed). Refused while publishing or after publishing.
- The render queue never picks it up (status `ready`).
- `PUT /:id/reel`, Render again, Post as a picture, Remove Reel and the slide editor refuse it with `REEL_EXTERNAL`.
- Caption edits keep the video untouched. As for every post, an edit sends it back to draft for approval.
- An imported Reel with its own audio isn't blocked when "allow silent Reels" is off. A silent import follows that setting.
- Publishing is the existing path:
  - Instagram gets the URL of the video in use (`REELS`, `share_to_feed`), polled until it's verified.
  - Threads, when chosen, is posted separately after Instagram (`post.threads`). A failed Threads post never republishes the Instagram Reel.

## Reliability

- **State in MongoDB.** `AquaMcpReelUpload` holds status, `receivedBytes`, leases, attempts and errors. Records are purged by TTL:
  - a day after an unused URL expires;
  - `MCP_REEL_RETENTION_DAYS` (default 5) after `ready` if no draft was made;
  - kept for good once a post uses the upload.
- **Processing.** It starts in-process right after the last byte. The `social-reel-render` job, which runs every minute, also picks up uploads that wait for a retry or that a restart interrupted (an expired lease). It only takes uploads whose file is on this host.
- **Retries.** At most 3 attempts, with backoff of 1 minute, then 5 minutes. Storage, logo and FFmpeg failures are retried. An invalid file is refused at once.
- **Restart.** One process writes each upload (a lease with the process boot id), and a restarted process takes over its own host's leases at once. Temp files older than the URL lifetime plus a day are swept.
- **Missing temp file.** If the file is gone (for example after a redeploy without a volume), the upload goes back to `pending` with `UPLOAD_FILE_MISSING`. The client calls create again with the same key and re-sends.
- **Never lost or duplicated.** The client keeps its rendered file until `aquakart_create_reel_draft` returns a postId. Every step is idempotent: the upload key, the draft key, one post per upload, and one post per video hash.
- **Logs.** JSON lines `mcp.reel_upload.*` and `mcp.social.reel_draft` hold uploadId, sizes, codes and durations. They never hold the token, the URL or OAuth tokens.

## Claude Code: connection and permissions

Use the existing server and its OAuth (PKCE, refresh tokens, revocation in the CRM):

```bash
claude mcp add --transport http aquakart https://api.aquakart.co.in/v1/mcp
```

Run `/mcp` in Claude Code, sign in as a staff member with `social.read` and `social.manage`, and grant only:

- `social:read`;
- `social:write`;
- `social:upload`;
- optionally `products:read`, for product facts;
- `social:autopublish` only if this client should publish without approval (needs the CRM permission `social.autopublish` and the master switch; see [Automatic publishing](SOCIAL_AUTOPUBLISH.md)).

`aquakart_get_brand_assets` needs no scope. Don't grant `instagram:publish` or `invoices:*`. Customer, order and payment data is never reachable through MCP.

Approving the steps once. Claude Code asks before each MCP tool call and shell command unless they're allowed. For the reel workflow, add to the project's `.claude/settings.json`, so the user approves this list once:

```json
{
  "permissions": {
    "allow": [
      "mcp__aquakart__aquakart_get_brand_assets",
      "mcp__aquakart__aquakart_create_reel_upload",
      "mcp__aquakart__aquakart_get_reel_upload",
      "mcp__aquakart__aquakart_create_reel_draft",
      "mcp__aquakart__aquakart_get_social_draft",
      "Bash(curl --fail -sS -X PUT:*)",
      "Bash(curl -sSI:*)",
      "Bash(sha256sum:*)",
      "Bash(stat:*)"
    ]
  }
}
```

With `publishMode: "manual"`, publishing and approval stay with people in the CRM. A client that uses automatic publishing also needs `"mcp__aquakart__aquakart_update_social_draft"` in the list, and the `social:autopublish` grant; the server's own checks and the master switch still apply.

Client procedure (for the agent):

1. Render `reel.mp4` (1080×1920 30 fps H.264 High, AAC 48 kHz ≤ 128 kb/s or silent, `-movflags +faststart`). Either without a logo, or with the real logo file from `aquakart_get_brand_assets` and `preBranded: true` on the upload. Compute its size and `sha256sum`.
2. Write a job file next to it, for example `reel.job.json` with the size, SHA-256 and `idempotencyKey`. The video stays on disk until a postId exists.
3. Call `aquakart_create_reel_upload`, then PUT with curl. If the transfer is cut off, resume with HEAD + Content-Range. If the URL expired, call create again with the same key.
4. Poll `aquakart_get_reel_upload` every 10–20 seconds until `ready`, then check `preview.videoUrl`. If it's `failed`, fix the problems and use a new key.
5. Call `aquakart_create_reel_draft` and store the postId in the job file. Verify with `aquakart_get_social_draft`.
6. If a call answers 401 or `INSUFFICIENT_SCOPE` (the token expired, was revoked or lacks a scope):
   - report `AUTH_REQUIRED`;
   - keep the job file and the video;
   - after `/mcp` re-authentication, continue from the job file with the same keys.

   The upload URL keeps working on its own until `expiresAt`, and a ready upload waits `MCP_REEL_RETENTION_DAYS`.

## Configuration

| Variable                      | Default                          | Meaning                                 |
| ----------------------------- | -------------------------------- | --------------------------------------- |
| `MCP_REEL_MAX_BYTES`          | 100 MB (also the maximum)        | Largest file accepted                   |
| `MCP_REEL_MAX_SECONDS`        | 90 (max 120)                     | Longest video accepted                  |
| `MCP_REEL_UPLOAD_TTL_SECONDS` | 7200 (600–86400)                 | Lifetime of an upload URL               |
| `MCP_REEL_RETENTION_DAYS`     | 5 (max 6)                        | How long a ready, unused upload is kept |
| `MCP_REEL_UPLOAD_DIR`         | `<os tmp>/aquakart-reel-uploads` | Temp folder for partial files           |

These also need to be in place:

- the MCP settings: `MCP_PUBLIC_BASE_URL` and the OAuth settings;
- Cloudinary;
- FFmpeg/FFprobe, from the Docker image;
- the logo setting.

The social media cleanup grace period (`social.cleanup.graceDays`, default 7) must stay longer than `MCP_REEL_RETENTION_DAYS`.

Single instance: the production container is one process, and temp files survive process restarts (`--restart unless-stopped`) but not a redeploy. To keep partial uploads across redeploys, mount a host folder at `MCP_REEL_UPLOAD_DIR`. With several API instances, a byte range must reach the instance that holds the file (sticky routing or a shared volume).

Daily scheduling: nothing here starts a recurring job. With `publishMode: "manual"`, posts publish only when staff approve them and press Publish now or Schedule. Automatic publishing is off until an administrator switches it on (`social.autoPublish.enabled`). Keep both off for imported Reels until the end-to-end flow has passed acceptance on the live server.

## Code

- `src/models/mcp/mcpReelUpload.js`: upload records.
- `src/models/socialPost.js`: `reel.external`, and a unique index on its `sourceSha256`.
- `src/services/mcp/reelUploadTools.js`: sessions, receive/resume, processing, sweep.
- `src/services/mcp/reelUploadSchemas.js`: the 3 tools.
- `src/services/mcp/socialTools.js`: `createReelDraft`, and replacement via `updateSocialDraft`.
- `src/social/reels/externalReel.js`: probe checks, brand overlay, FFmpeg arguments, processor (`asIs`, `brand` with or without the logo).
- `src/routes/mcp.js`: HEAD/PUT `/reel-uploads/:token`.
- `src/services/mcp/index.js`: wiring and `loadBrandLogo`.
- `src/social/index.js`: the render job also processes imports.
- `src/social/views.js`: `reel.external` and the audio blocker.
- `src/social/reels/{reels,slideEditor}.js`: `REEL_EXTERNAL` guards.

Tests are in `test/mcpReelImport.test.js`. The real-FFmpeg case runs when `ffmpeg` and `ffprobe` are on PATH.

## Deploy and roll back

Deploy:

1. Merge the branch; Jenkins builds the image, which has FFmpeg.
2. No migration is needed: the new collection and indexes are created by Mongoose on start. Check that the unique index `reel.external.sourceSha256` was built.
3. Reconnect Claude Code (`/mcp`) so the grant includes `social:upload`. Existing grants keep working for the other tools.

Smoke test on the live server, without publishing:

1. Upload a short test reel.
2. Check `ready`, the preview and the logo.
3. Create the draft and see it in CRM → Social posts with the "Imported video" label.
4. Reject or delete it there.

Roll back:

1. Redeploy the previous image. The reel tools disappear and `/reel-uploads` answers 404.
2. Existing imported drafts stay valid Reels with a ready video. On the old code their settings editor isn't guarded, so don't press Render again on them.
3. `AquaMcpReelUpload` records expire by TTL, or drop the collection. Unused Cloudinary videos are removed by the weekly social media cleanup after the grace period (once it is out of dry run).

## YouTube Shorts

The same ready upload can go to Instagram, Threads and YouTube: `platforms` on `aquakart_create_reel_draft` takes any combination of `instagram`, `threads` and `youtube`, and `youtube` holds the YouTube title, description, tags, category, language (`te`), privacy and disclosures. The stored MP4 (for `preBranded: true` the file as sent) is uploaded unchanged. Check `aquakart_get_social_connections` first; statuses and the Shorts link are in `aquakart_get_social_draft` (`youtube`). See [YouTube Shorts](SOCIAL_YOUTUBE.md).
