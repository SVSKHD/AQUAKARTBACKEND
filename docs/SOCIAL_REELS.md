# Instagram Reels, Audio Library and scheduled publishing

CRM → Social Posts. A social post (see [Social drafts](SOCIAL_DRAFTS.md)) can be turned into an Instagram Reel:

- its picture plus a clip from the Audio Library;
- rendered to MP4 on this server with FFmpeg;
- checked with FFprobe;
- previewed in the review drawer;
- approved, then published now or at a scheduled time.

Picture posts work as before and can be scheduled too.

The workflow is:

1. Upload audio.
2. Attach it to the post.
3. Configure the Reel.
4. Generate the video.
5. Play it.
6. Approve.
7. Publish now or schedule.

## Rules

- **Creating a video never publishes.**
  - Rendering ends with a stored, checked MP4.
  - Only `socialTools.publishSocialPost` publishes. It is reached by the Publish button, the MCP publish tool, or the `social-scheduled-publish` job.
- **Only explicit instructions are published.** The job publishes only posts that meet all three conditions:
  - `publishSchedule.state = "scheduled"`;
  - set by a person through `POST /:id/schedule`, which needs `social.review` and `instagram.publish`;
  - `status = "approved"`.

  The older `scheduledFor` field stays informational. Drafts and historical records are never published automatically.

- **Any render change invalidates.** Saving different Reel settings does three things:
  - queues a new video and hides the old one, which is deleted from Cloudinary;
  - puts the post back to `draft`, so it needs approval again;
  - cancels a pending schedule.

  Editing or rejecting a post also cancels its schedule. While a post is publishing, edits, reviews and cancelling are refused (`PUBLISH_IN_PROGRESS`).

- **Approval needs a ready video.** The post's `checks.problems` includes `video` until the rendered video matches the current settings. Publishing refuses with `REEL_NOT_READY`.
- **Never twice.** Instagram publishing reuses the existing asset state machine:
  - one asset per rendered video, keyed by its SHA-256;
  - `PUBLISH_UNCERTAIN` is reconciled before any new attempt.

  The MP4 carries the post id in its metadata, so two posts never share an asset.

## Audio Library

| Step                   | Route                                                                                                                                                  | Permission      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| List (`?category=&q=`) | `GET /v1/crm/social-posts/audio`                                                                                                                       | `social.read`   |
| Upload signature       | `POST /v1/crm/social-posts/audio/uploads` → `{ publicId, uploadUrl, fields, maxBytes, expiresAt }`                                                     | `social.manage` |
| Register after upload  | `POST /v1/crm/social-posts/audio` `{ publicId, title, category, artist?, licence?, notes?, licenceConfirmed: true }` → 201 (200 if already registered) | `social.manage` |
| Edit details           | `PATCH /v1/crm/social-posts/audio/:audioId`                                                                                                            | `social.manage` |
| Remove                 | `DELETE /v1/crm/social-posts/audio/:audioId` (409 `AUDIO_IN_USE` while an unpublished Reel uses it)                                                    | `social.manage` |

**Upload flow:**

1. The CRM posts the file straight to Cloudinary's upload API, using the signed fields. The API secret never leaves the server, and the file never passes through this API, so there's no body-size limit to hit.
2. The CRM calls Register. The server checks:
   - the public id is `aquakart/social-audio/aud_<32 hex>`;
   - the licence is confirmed;
   - the file exists in Cloudinary, at most 25 MB;
   - the downloaded file passes FFprobe: real audio, no video, 1 s to 15 min, MP3 / WAV / AAC / M4A.
3. Only then is it listed. Rejected uploads are deleted from Cloudinary.

**Stored data:** MongoDB holds metadata only (`AquaSocialAudio`):

- title, category (`music`, `voiceover`, `sound_effect`, `ambient`, `other`), artist, licence note;
- format, codec, duration, sample rate, channels, bytes, sha256;
- the Cloudinary URL.

## Reel settings and rendering

| Action                           | Route                                          | Permission      |
| -------------------------------- | ---------------------------------------------- | --------------- |
| Save settings (queues the video) | `PUT /:id/reel` `{ expectedRevision, config }` | `social.manage` |
| Render again after a failure     | `POST /:id/reel/render` `{ expectedRevision }` | `social.manage` |
| Back to a picture post           | `DELETE /:id/reel` `{ expectedRevision }`      | `social.manage` |

`config` (validated in `src/social/reels/settings.js`):

- `durationSec`: 5–90, default 10 (V2).
- `effect`: `none` | `zoom_in` | `zoom_out`, default `none` (V2; zoom is 8% slow zoom).
- `background`: `blur` | `dark` | `light`, default `blur`.
- `fadeVideo`: default false (V2); true fades in from black and out to black.
- `audio`: null, or:
  - `audioId`;
  - `startSec`, `endSec`: the trimmed part;
  - `volume`: 0–2;
  - `loop`: repeats the part to fill the video;
  - `fadeInSec`, `fadeOutSec`: 0–10.

**Output:**

- 1080×1920, 30 fps, H.264 (high, level 4.1, CRF 20, yuv420p);
- AAC 160 kbit/s, 48 kHz stereo;
- MP4 with `+faststart`.

The picture keeps its aspect ratio: the whole picture sits centred on a blurred, darkened copy of itself, or on a dark or light brand colour. Without audio, a silent track is added.

**Pipeline** (`src/social/reels/`):

1. `renderer.js`: sharp composes the still. Zoom effects get a 2× still so the zoom stays smooth.
2. `ffmpeg.js` builds the argument list and runs `ffmpeg` with `child_process.spawn`. The shell is disabled, there are 2 threads, and the process is killed after 10 min.
3. `ffprobe` checks the result:
   - MP4 container, H.264 at 1080×1920 yuv420p and 30 fps;
   - AAC at 48 kHz;
   - duration within ±0.35 s;
   - at most 100 MB;
   - `moov` before `mdat`, i.e. fast start.
4. Any problem fails the render with `RENDER_INVALID` and the list of problems.

**Queue:**

- The `social-reel-render` scheduled job runs every minute and never overlaps itself, so one render at a time. It claims the oldest `queued` Reel with a 15-minute lease.
- A lease that expires (crash or restart) is picked up again, up to 3 attempts.
- Storage, download and timeout errors are retried. Others fail, and staff can press "Render again".
- A render that finishes after the settings changed is thrown away and its upload deleted.
- Saving settings starts the job at once (`runJobNow`).

**Storage:** the video goes to Cloudinary at `aquakart/social-reels/reel_<postId>_<hash16>` as resource type video. It is served over HTTPS with HTTP Range support, for the CRM player and for Meta's `video_url` fetch. The reference and FFprobe summary live on the post (`reel.render.video`), so the preview survives refreshes and restarts.

## Publishing

**IMAGE:** unchanged. A temporary JPEG copy goes to `aquakart/instagram-temp/`, an `image_url` container is created, the post is published and verified, and the temporary copy is cleaned up.

**REELS:**

1. `instagramTools.prepareInstagramReel` creates or reuses the asset: `mediaType: "REELS"`, delivery URL = the rendered video.
2. `createContainer` sends `media_type=REELS`, `video_url`, `caption` and `share_to_feed=true`. Alt text isn't sent for Reels.
3. The container is polled for up to 24 × 5 s while Meta processes the video. If it's still processing, the step fails with retryable `CONTAINER_PROCESSING`.
4. Then the post is published, the media and permalink are fetched, and the asset is marked `PUBLISHED_VERIFIED` with no cleanup, since the video is the post's permanent render.

Credentials and connection are the same as for picture posts (`INSTAGRAM_*`, Meta OAuth).

## Publish now / Schedule

| Action                | Route                                                                                 | Permission                            |
| --------------------- | ------------------------------------------------------------------------------------- | ------------------------------------- |
| Publish now           | `POST /:id/schedule` `{ expectedRevision, at: null }`                                 | `social.review` + `instagram.publish` |
| Schedule / Reschedule | `POST /:id/schedule` `{ expectedRevision, at: "<ISO UTC>" }` (1 min to 60 days ahead) | same                                  |
| Cancel                | `DELETE /:id/schedule` `{ expectedRevision }`                                         | same                                  |

The post must be approved, for Instagram, Instagram must be configured, and a Reel's video must be ready. Otherwise the request fails with the first entry of `publishBlockers`, which every post view also carries.

`publishSchedule` fields:

- `state`: `scheduled`, `publishing`, `published`, `failed` or `cancelled`;
- `mode`, `at`, `by`, `setAt`, `attempts`, `nextAttemptAt`, `lastError`.

Times are stored in UTC; the CRM shows Asia/Kolkata.

**The `social-scheduled-publish` job** runs every minute:

- It claims one due post at a time with a 20-minute lease. An expired lease from a crash or restart is picked up again.
- It calls `publishSocialPost` as the person who scheduled it.
- Temporary Meta or storage problems and unclear outcomes are retried with backoff (2, 4, 8 … max 30 min), up to 6 attempts.
- Refusals fail at once.
- Each success or final failure adds a CRM notification, plus a Discord message when the content automation webhook is set.

## Operations

- **Docker image:** `apk add ffmpeg`, which brings `ffmpeg`, `ffprobe` and libx264. The build checks that libx264 is present.
- **Self-test after a deploy:** `docker exec aquakartbackend_container npm run reels:selftest`. It renders a test Reel (and the default 10 s still Reel) from a generated picture and tone into the temp folder, checks that a silent track is refused, makes an MP3 preview, reports Aureon health and prints the FFprobe summary; exits 1 if a check fails. Nothing is uploaded or posted.
- **CPU:** one render at a time, `-threads 2`, `veryfast` preset.

## Tests

`test/socialReels.test.js` uses the real social and Instagram tools with fake Meta, Cloudinary and MongoDB. It covers:

- settings validation and hash invalidation;
- FFmpeg arguments: format, trim, loop, fades, silent track;
- spawn without a shell;
- FFprobe checks for Reels and audio;
- the still frame;
- the render queue: invalidation, stale render, retry or fail, lease recovery;
- the REELS publish branch;
- scheduling: old `scheduledFor` is never published, due-only, reschedule, cancel, edit or reject cancels, retry and failure alerts, crash recovery.

No FFmpeg runs in the unit tests.

V2 (Aureon library, Stories, SEO, cleanup, campaigns): see [SOCIAL_V2.md](SOCIAL_V2.md).
