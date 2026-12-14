# Social Media Automation V2

Builds on [SOCIAL_REELS.md](SOCIAL_REELS.md). Nothing in V2 publishes on its own. Every post still needs a person's approval in the CRM, and a scheduled time only applies to a post a person scheduled.

## What it adds

| Part                              | Code                                                                                          | Notes                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Permanent Audio Library on Aureon | `src/social/audio/localStore.js`, `src/social/reels/audioLibrary.js`                          | Files are written atomically and checked by SHA-256. The store never creates its root folder and refuses to write unless that folder is a mounted volume. Cloudinary copies are kept until someone releases them on purpose.                                                                                                                     |
| Signed streaming                  | `src/social/audio/streamToken.js`, `src/routes/socialAudioStream.js`                          | `GET/HEAD /v1/social/audio/:id/stream?exp&sig`. Supports Range requests. Links are HMAC-signed with a key derived from `JWT_SECRET` and expire after 2 h. The browser never sees storage paths or credentials.                                                                                                                                   |
| Provider order and fallback       | `settings.social.audio.providerOrder`                                                         | The first healthy provider stores new files. Import from https only, from hosts listed in `importHosts`.                                                                                                                                                                                                                                         |
| Recommendation                    | `src/social/audio/recommend.js`                                                               | Scores tracks by mood and word overlap with the topic. Recently and often used tracks score lower, so the same one isn't repeated. Long tracks start after a 10% intro.                                                                                                                                                                          |
| Non-blocking audio                | `reels.saveReel`, `resumeWaitingForAudio`                                                     | V3 M1: with no fitting track an automatic Reel is rendered silent (silent Reels are on by default). Only when `allowSilentPublish` is switched off does it wait (`waiting_audio`) and publishing is blocked (`AUDIO_REQUIRED`). No new artwork and no repeated paid requests either way.                                                         |
| 1080×1920 artwork                 | `src/content/lib/banner.js` (`PHOTO_FRAMES.reel`), `src/content/channels/instagram/stages.js` | OpenAI 1024x1536, then the official logo is composited (never redrawn), within safe areas. Square output is unchanged; `settings.social.reels.automatic=false` brings the square drafts back.                                                                                                                                                    |
| Reel checks                       | `src/social/reels/renderer.js`, `ffmpeg.js`                                                   | 10 s still image (no zoom, no fades) by default, then FFprobe validation. A Reel with audio must peak above −45 dB, otherwise it is `RENDER_INVALID`.                                                                                                                                                                                            |
| Story                             | `src/social/storyPublisher.js`                                                                | After a Reel publishes (`share_to_feed`), the same video is posted as a Story, tracked separately. Idempotent: the container id is saved first, and a container that may already be published is reconciled from the account's live Stories, otherwise it becomes `uncertain`. Up to 6 attempts with backoff. A person can retry only the Story. |
| Social SEO                        | `src/social/seo/*`                                                                            | Uses Meta Hashtag Search / Business Discovery only when the app is allowed to (30 hashtags per 7 days budget). Results are cached. Otherwise it falls back to `topic_suggestions`, labelled as such. Research never blocks a post.                                                                                                               |
| Cleanup                           | `src/social/cleanup.js`                                                                       | Deletes temporary Cloudinary social media once the Reel and the Story are both verified. Never deletes blog, product or category images, logos, the Audio Library, assets shared with another post, or pending, failed or uncertain posts. A lightweight history stays on the post.                                                              |
| Weekly job                        | scheduler `social-media-cleanup`                                                              | "Social Media Storage Cleanup", Sunday 02:00 IST, shown in CRM → Jobs. Only reports while `settings.social.cleanup.dryRun` is true (the default).                                                                                                                                                                                                |

## CRM endpoints (`/v1/crm/social-posts`)

| Endpoint                                                                          | Permission                        |
| --------------------------------------------------------------------------------- | --------------------------------- |
| `POST /audio/import` `{url, title, category, licenceConfirmed, …}`                | social.manage                     |
| `GET /audio/recommendations?topic=`                                               | social.read                       |
| `GET /audio/health`                                                               | social.read                       |
| `POST /audio/migrate` `{dryRun=true}`                                             | social.manage                     |
| `POST /audio/release-cloudinary` `{dryRun=true}`                                  | social.manage                     |
| `PUT /:id/reel` with `config.autoAudio: true`                                     | social.manage                     |
| `POST /:id/seo`                                                                   | social.manage                     |
| `POST /:id/story/retry`                                                           | social.review + instagram.publish |
| `DELETE /:id` `{expectedRevision}` (rejected posts only; audited with the reason) | social.review                     |
| `POST /:id/picture` `{expectedRevision}` (post as a picture, no video)            | social.manage                     |
| `PUT /:id/story-option` `{enabled: true                                           | false                             | null}` | social.review |

Post views gain `story`, `seo`, `cleanup`, `campaign`, `reel.autoAudio`, `reel.audioPick` and `video.audioMaxDb`. Audio views gain `playbackUrl`, `provider`, `storage`, `tags`, `usageCount` and `lastUsedAt`.

### Reel artwork drafts (9:16)

Automatic posts in Reel mode make 1080×1920 artwork. The draft check accepts
a 9:16 poster only when the in-process automation says so
(`ctx.reelArtwork`, set by the content facade; MCP clients can't), or when
the post is a Reel. A picture post with Reel artwork can't be published as a
picture (`aspectRatio` check) until it is made into a Reel. Caption edits keep
the accepted poster; a replacement picture must be a feed shape. These drafts
use the idempotency key `content:<job>:reel-social:<sha>`, so jobs that
failed with `INVALID_ASPECT_RATIO` under the old key run again on Retry.

### Artwork sizes (Reel mode)

The brand step makes two images from the same photo (one paid picture): a
4:5 feed picture (1080×1350, `PHOTO_FRAMES.feed`, stored under
`aquakart/content/feed/`), which is the post's picture and always passes the
feed check, and the 9:16 Reel artwork (1080×1920, `aquakart/content/reel-art/`),
attached as `post.reelArtwork` (`ctx.reelArtworkMediaId` from the automation
facade only). The Reel and picture Stories use the 9:16 artwork. Both have the
logo in its own reserved zone; the validate step checks both sizes.

### Picture instead of a Reel (a person's choice)

V3 M1: automatic posts are no longer turned into picture posts when the Audio
Library has no usable track; they become silent Reels (see
[SOCIAL_REELS.md](SOCIAL_REELS.md), audio modes). `POST /:id/picture` ("Post
as a picture") stays available for any post, also a Reel. 9:16 Reel artwork can't be a feed
picture, so the server makes a 4:5 (1080×1350) version
(`src/social/feedPicture.js`: the whole artwork, logo included, scaled to fit
on a blurred copy of itself; nothing cropped, logo not redrawn), stores it like
any poster (SHA-256 de-duplicated) and keeps the original in
`post.reelArtwork`. Making a Reel later switches back to the original. Picture
Stories use the 9:16 original. Views add `needsFeedPicture` (picture post with
9:16 artwork; approval is refused with a message pointing to "Post as a
picture") and `reelArtwork`. Cleanup and "still in use" checks include
`reelArtwork`.

### Story after publishing (all posts)

Every published post, picture or Reel, can also go to the Story. The post's
`storyOnPublish` (set in the CRM's Publish panel before publishing; refused
with `ALREADY_PUBLISHED` afterwards) wins; null follows
`social.reels.publishStory` (on by default). Reels post their video; picture
posts post their image (`media_type=STORIES` with `image_url`; no image →
`STORY_IMAGE_MISSING`), reconciled against live IMAGE Stories. Picture posts
published directly from the CRM queue the Story after the publish succeeds; a
failure to queue never fails the publish. Cleanup waits for the Story.

## Settings (`CONTENT_AUTOMATION.social`, edited in Blog Automation → Settings)

| Group          | Defaults                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reels`        | `automatic` true, `durationSec` 10, `audioFade` true, `allowSilentPublish` true (V3 M1), `silentTrack` "aac", `profile` "standard", `publishStory` true, `shareToFeed` true |
| `publishTimes` | morning 09:30, afternoon 13:30, evening 18:30                                                                                                                               |
| `audio`        | `providerOrder` aureon, cloudinary; `importHosts` empty                                                                                                                     |
| `cleanup`      | `enabled` true, `dryRun` true, `graceDays` 7                                                                                                                                |
| `seo`          | `enabled` true, `maxHashtags` 12, `location` Hyderabad; competitors KENT, Pentair, Ion Exchange, ZeroB and Aquaguard, all with empty usernames                              |

## Deployment

**No new environment variables.**

1. **Aureon folder.** On the host, create `/mnt/spasta-data/ai-storage/social-media/audio-library/aquakart`. The Jenkinsfile mounts it at `/data/aquakart/audio-library` only if it exists, and the store refuses to write unless it is a mounted volume. Without it, audio stays on Cloudinary and `GET /audio/health` says why.
2. **Self-test.** After deploying, run `docker exec aquakartbackend_container npm run reels:selftest`.
3. **Meta permissions (optional).** SEO uses Meta data only with these permissions; without them it falls back to labelled topic suggestions.
   - Hashtag Search needs App Review for Instagram Public Content Access.
   - Business Discovery needs `pages_read_engagement`.
   - The OAuth flow currently asks only for `instagram_basic` and `instagram_content_publish`.
4. **First cleanup run.** Keep `cleanup.dryRun` on and run the job from CRM → Jobs. Review the report, then switch dry run off in Settings.
5. **Cloudinary audio.** Remove it only after Copy to Aureon reports every track copied, and only with Release Cloudinary copies, which does a dry run first.

## Known limits

- Automatic drafts now default to Reels. Until the library has licensed tracks, they wait for audio.
- Portrait pictures cost more per image than square ones (priced by pixels).
- Competitor research needs the usernames filled in Settings.
