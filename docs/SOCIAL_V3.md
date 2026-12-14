# Social Automation V3

V3 is built in milestones; each one is reviewed and accepted before the next
starts. **M1 (publishing reliability)** is described here. M2 (self-healing),
M3 (creative intelligence), M4 (CRM) and M5 (acceptance) are not built yet.

Rules that hold for every milestone: approval in the CRM before anything is
published; no automatic publishing except a schedule a person set on an
approved post; no paid image generation because of a video or publishing
failure; uncertain publishes are reconciled, never posted again blindly;
published posts are never modified; no new services or API keys.

## M1: publishing reliability

### Root causes fixed

| #   | Problem (audit, 2026-12-14)                                                                                                                                  | Fix                                                                                                                                                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Reels never rendered: silent Reels off by default and no licensed track fits, so a Reel waited for audio forever or automation turned it into a picture post | Silent Reels on by default; audio modes automatic / manual / none; automatic falls back to a silent Reel (`reel.audioNote`); automation never converts a Reel to a picture (`prepareAutomatedReel`); "Post as a picture" stays a person's choice                                                                                              |
| 2   | Audio 160 kb/s; no bitrate cap; checks skipped bitrate, GOP, edit lists, SAR, rotation, VFR, audio channels/bitrate, stream lengths                          | Encoding profiles (standard / compatibility / fallback), AAC-LC 128 kb/s; full FFprobe + keyframe + MP4 box validation ([SOCIAL_REELS.md](SOCIAL_REELS.md)). No Reel had reached Meta, so the 160 kb/s audio is not known to have caused a rejection                                                                                          |
| 3   | A container Meta couldn't process was treated as transient and the same MP4 resent up to 6 times; Meta's error text was lost                                 | `CONTAINER_FAILED` is retryable only for an expired container or a fetch problem; otherwise not resent. The container's status text and numeric error code are kept (`containerStatus`, `metaErrorCode`); message says "video" for Reels                                                                                                      |
| 4   | A non-retryable error (expired token) was replayed for 30 days, even after fixing the token                                                                  | Fresh attempts: `publishing.instagram.attempt` is part of the idempotency keys and goes up after a confirmed failure (outcome `failed`/`not_sent` with `retryable: false`); never after an uncertain outcome                                                                                                                                  |
| 5   | Locks (120 s) shorter than Reel processing (~2 min); a CRM publish and the scheduler could both reach `media_publish`                                        | Lease owners + heartbeats: `publishing.owner` (post) and `publishLockOwner` (asset, = operation id) are renewed every lock/3 while working; the operation lock is renewed too (`store.renewOperation`). Only the owner writes the outcome and the `PUBLISHING` marker, so a stale worker stops before `media_publish` (`PUBLISH_IN_PROGRESS`) |
| 6   | The CRM showed no blocker for a silent Reel but Publish now / Schedule refused it                                                                            | `scheduler.blockersOf` reads the same setting as the CRM view (`getSettings`)                                                                                                                                                                                                                                                                 |
| 7   | A Reel from a non-feed picture (e.g. 2:3) rendered but couldn't be approved (feed shape rule)                                                                | Reels skip the feed shape rule (the still fits the whole picture into 9:16); the picture only needs ≥ 320 px                                                                                                                                                                                                                                  |
| 8   | A crash during the 3rd render left the Reel "rendering" forever                                                                                              | `recoverAbandonedRenders` (render job) marks it failed (`RENDER_INTERRUPTED`) so "Render again" works; render retries back off                                                                                                                                                                                                                |
| 9   | `campaign.reelMediaId` always null (`mediaId` vs `externalId`); `reels.shareToFeed` unused                                                                   | Reads `externalId`; `share_to_feed` follows `reels.shareToFeed` (stored on the Reel at save, sent with the container)                                                                                                                                                                                                                         |
| 10  | A Story could be marked verified without reading it back                                                                                                     | Verified only when `getMedia` returns that id; otherwise `STORY_UNVERIFIED` (retried, verify only) and finally `uncertain`                                                                                                                                                                                                                    |
| 11  | Image wording on Reel errors; "Scheduled … failed" for Publish now; "it will be retried shortly" with no retry                                               | Reel wording; notification titles by kind and mode; processing message says nothing was posted                                                                                                                                                                                                                                                |
| –   | A direct publish interrupted by a restart stayed "publishing"                                                                                                | The publish job reconciles stale direct publishes through their asset (`recoverStalePublish`, never posts): published / back to approved (`not_sent`) / approved with outcome `uncertain`                                                                                                                                                     |
| –   | A READY container was reused after Meta's 24 h expiry                                                                                                        | Re-checked before use; re-made after 23 h or when not FINISHED                                                                                                                                                                                                                                                                                |

### Error records

Post (`publishing.instagram.lastError`, `publishSchedule.lastError`,
`reel.render.error`, `story.lastError`) and asset errors keep, when Meta gave
them: `code`, `message` (tokens redacted), `at`, `retryable`, `step`
(preparing / container / processing / publishing / verifying / rendering),
`httpStatus`, `graphCode`, `graphSubcode`, `graphType`, `fbtraceId`,
`userMessage`, `containerStatus`, `metaErrorCode` (`metaErrors.js`). Tokens are
never stored (`sanitizeText`).

### Publish states and outcomes

Post views add `publishState`: `rendering`, `queued` (Publish now accepted),
`scheduled`, `processing` (Instagram processing the media), `publishing`,
`verified`, `uncertain`, `failed`, or null. `publishing.instagram` adds `step`
and `stepAt` (while running), `outcome` (`not_sent` | `failed` | `uncertain`)
and `attempt`.

A retry ("Try again" → `POST /:id/publish`):

| Last outcome                                                  | What the retry does                                                                            |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| already published (asset verified)                            | returns `alreadyPublished`, nothing sent                                                       |
| `uncertain`                                                   | same attempt: the asset is reconciled with Meta first; unknown → refused (`PUBLISH_UNCERTAIN`) |
| `failed` / `not_sent`, retryable                              | same attempt (the operation runs again)                                                        |
| `failed` / `not_sent`, not retryable (e.g. token fixed since) | fresh attempt (new keys); the asset still refuses to publish twice                             |

### Data changes (additive)

- `SocialPost`: `reel.audioMode`, `reel.audioNote`, `reel.shareToFeed`, `reel.config.silentTrack`, `reel.render.{profile,nextAttemptAt,validation}`, extra fields on `reel.render.video`, `publishing.owner`, `publishing.instagram.{step,stepAt,outcome,attempt}`, extended error records.
- `AquaInstagramAsset`: `publishLockOwner`, `shareToFeed`, `containerCreatedAt`, extended `lastError`.
- Settings `social.reels`: `allowSilentPublish` default true, new `silentTrack` ("aac" | "none"), `profile` ("standard" | "compatibility" | "fallback").
- `RENDERER_VERSION` 2: new config hashes for new saves; existing ready videos stay valid (the stored hashes are compared, not recomputed).

Older code ignores the new fields; older records work without them.

### Existing stuck posts: recovery procedure

Run inside the backend container after the approved deploy:

1. `npm run reels:m1-migrate` — dry run, prints the report (settings, Reels waiting for audio, abandoned renders, failed renders worth re-queueing, stale publishes, failed assets, approved posts whose last publish failed) and the settings rollback patch. Keep the output.
2. `npm run reels:m1-migrate -- --apply` — switches `allowSilentPublish` on, moves Reels waiting for audio to automatic audio (track if one fits, otherwise a silent video is queued; same artwork, still a draft), marks abandoned renders failed and re-queues renders that failed only for `AUDIO_REQUIRED`/`RENDER_INTERRUPTED`, and reconciles stale direct publishes (never posts).
3. The render job makes the videos; staff review and approve them in the CRM.
4. Approved posts whose last publish failed (e.g. "Pressure Pump for Shower", `META_TIMEOUT`) need nothing repaired: "Try again" publishes them. That is a live Instagram post and needs the administrator's approval.

Nothing in the procedure approves, publishes or generates images.

### Rollback

1. Settings: apply the printed rollback patch (`allowSilentPublish` back to the previous value) in Blog Automation → Settings, or leave it on (harmless with the old code, which then allows silent publishing).
2. Code: revert the M1 merge and redeploy.
3. Data written by M1 is additive. With the old code: Reels queued by M1 render with the old encoder (hash mismatch → the old code renders them again when saved); `waiting_audio` semantics return; `publishing.owner`, `attempt`, `outcome` and the extra error fields are ignored; a post left "publishing" needs the old manual Publish again after its lock expires (no automatic reconciliation).
4. Scheduler: scheduled posts keep working (same states and fields). Posts published with a fresh attempt keep their (different) idempotency keys; replays of those keys are not needed by the old code.
5. Videos rendered by M1 are valid MP4s for the old code (its checks are a subset).

### Remaining risks

- No Reel has reached Meta yet: Meta's acceptance of the profiles is verified only against its published spec until the M5 live tests.
- Silent Reels may get less reach than Reels with audio.
- Container error texts are not documented as a stable format; `metaErrorCode` is parsed from the text when present.
- The Docker media tests need Docker (not installed on the development PC).
- A reconnected Instagram token still needs a restart to be used (unchanged; M2).

### Real FFmpeg results (CI, 2026-12-14)

GitHub Actions workflow `Reels Docker tests` (`.github/workflows/reels-docker-test.yml`) builds `Dockerfile.reels-test` (node:22-alpine + Alpine ffmpeg 9.1, same as production) and runs `test/media/*.test.js` plus `reels:probe-report`. No secrets, no DB, nothing uploaded or posted. Run 49353944434: 7/7 pass.

The first two runs found two validator bugs that mocks could not: with B-frames and no edit list the first frame's pts is the composition delay (~2 frames), so "starts on a keyframe" and the last keyframe stretch are now measured from the stream's first frame to the video stream's end.

| case                  | size      | H.264    | video kb/s | max GOP s | audio             | audio kb/s | edit list | problems                                     |
| --------------------- | --------- | -------- | ---------- | --------- | ----------------- | ---------- | --------- | -------------------------------------------- |
| before (pre-M1 args)  | 1080x1920 | High 4.1 | 223        | 2         | AAC LC 48 kHz 2ch | 159        | yes       | not yuv420p; audio 159 kb/s > 128; edit list |
| standard + track      | 1080x1920 | High 4.1 | 242        | 2         | AAC LC 48 kHz 2ch | 127        | no        | none                                         |
| compatibility + track | 1080x1920 | Main 4.0 | 173        | 2         | AAC LC 48 kHz 2ch | 127        | no        | none                                         |
| fallback + track      | 720x1280  | Main 3.1 | 90         | 2         | AAC LC 48 kHz 2ch | 127        | no        | none                                         |
| standard silent AAC   | 1080x1920 | High 4.1 | 242        | 2         | AAC LC 48 kHz 2ch | 2          | no        | none                                         |
| standard video-only   | 1080x1920 | High 4.1 | 242        | 2         | none              | –          | no        | none                                         |

No Reel was ever sent to Meta before M1, so none of the "before" problems is a confirmed cause of a Meta rejection; they are departures from Meta's published Reel spec that M1 removes. Whether Meta accepts the video-only variant is confirmed only by the M5 live test.
