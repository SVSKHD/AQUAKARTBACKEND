# Agent change log

Dates use Asia/Calcutta. Newest dates first; append task entries within the
current date. This log begins on 2026-10-25; earlier work is not backdated.

Use this format for every task that changes code, configuration, dependencies,
tests, or docs:

```markdown
## YYYY-MM-DD

### Short task title

- Request/problem: ...
- Changes/result: ...
- Files: `path/to/file`, ...
- Validation: exact commands and outcomes; distinguish dry runs from live checks.
- Limitations/follow-up: ... (or None).
```

## 2026-12-30

### Product AR and 3D models

- Request/problem: shoppers should place a product at its real size through the phone camera; staff manage models in the CRM; nothing goes public without approval.
- Changes/result:
  - `/v1/product-ar` (admin): size verification, placement, GLB/USDZ upload with content checks, review, public switch, generation requests. Public product responses gain `ar` only while a model is verified, approved and on.
  - The product update route ignores `arModel`; an empty `arPhotos` list on update keeps the stored entries, as before.
  - Blender pipeline in `tools/ar-models/` (not in the Docker image) and nine phase 1 models, kept outside git.
- Files: `src/{models,controllers,routes,docs}/productAr.js`, `src/services/productAr/`, `src/utils/{arDimensions,arAssetValidation,publicProduct,catalogPhotos}.js`, `src/controllers/{product,storefrontCatalog}.js`, `app.js`, `tools/ar-models/`, `test/productAr.test.js`, `docs/PRODUCT_AR*.md`.
- Validation: full suite in three shards (`node --test --test-shard=i/3`): 1080 tests, 1070 pass, 9 skipped, 1 fail (`contentOpenAIImages` "OpenAI images default to off", already failing on `main`). The CRM screen was driven in Chrome against these routes with an in-memory store and stubbed Cloudinary: verify, upload, approve, switch on and off.
- Limitations/follow-up: no upload to Cloudinary and no test on a real phone yet; follow the staging checks in [PRODUCT_AR.md](PRODUCT_AR.md). Five phase 2 products wait for confirmed sizes.

## 2026-12-26

### Invoice customer phones from any country, with WhatsApp delivery

- Request/problem: staff must be able to enter mobile numbers of every country in the invoice dialog and send the invoice there on WhatsApp. Validation, storage and the sender accepted Indian numbers only.
- Changes/result:
  - Invoice create and update accept `+<country code><number>` (and `phoneCountry`). Foreign numbers are stored in `customerDetails.phoneInternational`; `phone` stays empty, so Indian-only flows skip them. Indian invoices are unchanged and no migration is needed.
  - WhatsApp to a foreign number uses Fast2SMS's Meta-format endpoint; Indian numbers keep the existing request. No SMS fallback abroad.
  - `normalizeIndianPhone` and `normalizeWhatsAppNumber` no longer read a ten-digit `+65…` number as Indian.
  - Offline customer profiles show, find and edit foreign numbers.
- Files: `src/utils/{customerPhone,invoiceAccess}.js`, `src/services/notifications/{fast2SmsInternational,fast2SmsWhatsApp}.js`, `src/services/invoiceSharing/invoiceDelivery.js`, `src/models/crm/invoice.js`, `src/controllers/crm/{invoice,customerProfile}.js`, `src/controllers/publicInvoice.js`, `test/internationalPhone.test.js`, `.env.example`, `docs/{FAST2SMS_WHATSAPP,PROJECT_MAP}.md`.
- Validation: `node --test test/internationalPhone.test.js` with mocked requests; full suite in three shards (`node --test --test-shard=i/3`): 1047 tests, 1037 pass, 9 skipped, 1 fail (`contentOpenAIImages` "OpenAI images default to off", already failing on `main`).
- Limitations/follow-up: no real message was sent, and Fast2SMS doesn't document whether this account may send abroad; confirm with them, then test one real number.

## 2026-12-25

### Publishing history: one record for each original, with its Instagram, Threads and YouTube results

- Request/problem: a Publishing History view in the CRM's Social module for content published through Claude and the Aquakart MCP: platforms grouped under the original, source, texts, status from real platform results, live links, branding, filters, daily / weekly / monthly counts, unique content apart from publications, history kept after media cleanup. Record and monitoring only: no scheduler, generation or approval changes.
- Changes/result:
  - New read-only `GET /v1/crm/social-posts/publishing-history` (`social.read`), built on request from `AquaSocialPost`, unlinked `AquaInstagramAsset` records and the MCP client registrations. No new collection, write, job or platform call; existing endpoints and publishing are unchanged.
  - Audit findings the design follows: `post.status` doesn't tell the whole result (it stays `published` when YouTube fails), so the status is computed per platform; `integration.source` is always `mcp`, so staff-made content is recognised by its Image studio job; MCP operations expire after 30 days, so they aren't used; cleanup deletes files but never posts.
  - Claude is named only when the MCP client can be verified; everything else is `other`.
- Files: `src/social/publishingHistory/{record,service,sources}.js`, `src/controllers/crm/publishingHistory.js`, `src/routes/crm/socialPosts.js`, `src/docs/publishingHistory.js`, `swagger-autogen.js`, `swagger-output.json`, `test/publishingHistory.test.js`, `docs/{SOCIAL_PUBLISHING_HISTORY,PROJECT_MAP,README}.md`.
- Validation: `node --test test/publishingHistory.test.js` 18/18. Full suite (`node --test`, three shards, no FFmpeg on this machine): 1037 tests, 1027 pass, 9 skipped, 1 fail, the pre-existing `contentOpenAIImages` settings test. `npm run swagger` OK (one path added). Fixtures only; not run against a database or a live server.
- Limitations/follow-up: at most 5,000 posts and 5,000 direct uploads are read on each request; language is null where it was never recorded; see "Limits" in the guide.

### YouTube Shorts as the third social destination (Connect YouTube, uploads, MCP automatic publishing)

- Request/problem: publish Reels to YouTube Shorts alongside Instagram and Threads, reusing the existing approval, automatic publishing (`social:autopublish`), publishing job and retries; Google OAuth with secure token storage, refresh and reconnect; YouTube metadata, privacy, audience and synthetic-content disclosure; independent per-platform status and failures; no duplicate uploads; Claude selects any combination of platforms through MCP and can publish with `auto_now`; no new schedules, no public test videos.
- Changes/result:
  - `src/social/youtube/`: config, Google/YouTube API client (stable error codes, redacted messages), OAuth (state hashed and single-use in the Meta OAuth state collection, `access_type=offline` + `prompt=consent`, both scopes checked, channel read and optionally pinned, refresh token encrypted in aqua-env `YOUTUBE_REFRESH_TOKEN`, access token in memory, `invalid_grant` → needs reconnect, revoke on disconnect), metadata (limits, defaults: post title, caption, hashtags, category 26, language te, private, not for kids, synthetic media disclosed for imports), publisher (resumable session saved before sending, resume / reuse, video id saved at once, processed = published, processing re-checks, quota 1 h, 6 attempts, rejected → new upload on retry).
  - Routes `GET /v1/social/youtube/callback` (public, before the logger), `/authorize`, `/status`, `/test`, `/disconnect`; CRM `PUT /v1/crm/social-posts/:id/youtube`, `POST …/youtube/retry`, `…/youtube/skip`.
  - Posts: `platforms` accepts `threads` and `youtube`; `youtube`, `youtubeMeta`, `youtubeOnPublish`; Instagram skipped for Threads/YouTube-only Reels (`publishing.instagram.status: skipped`, no Story); YouTube queued when the publish run starts (`onPublishStart`), so an Instagram failure doesn't stop it; cleanup waits for YouTube.
  - MCP: `platforms` + `youtube` on `aquakart_create_reel_draft` / `aquakart_update_social_draft` (refused up front when YouTube is selected but not connected), `youtube` / `youtubeMeta` in post views, new `aquakart_get_social_connections` (social:read) and `aquakart_retry_youtube` (instagram:publish). Same scopes and permissions; no new keys for Claude.
  - Swagger (`src/docs/socialYoutube.js`), `.env.example`, new `docs/SOCIAL_YOUTUBE.md` (Google requirements, flow, MCP, live private test, deploy/rollback); `docs/{MCP_REEL_IMPORT,SOCIAL_AUTOPUBLISH,PROJECT_MAP}.md`.
- Files: `src/social/youtube/*`, `src/routes/socialYoutube.js`, `app.js`, `src/models/socialPost.js`, `src/models/social/socialConnection.js`, `src/services/mcp/{socialTools,socialSchemas,reelUploadSchemas,server,store}.js`, `src/social/{index,publishSchedule,views,cleanup}.js`, `src/controllers/crm/socialReels.js`, `src/routes/crm/socialPosts.js`, `src/docs/{socialYoutube,mcp,routeGroups}.js`, `swagger-autogen.js`, `swagger-output.json`, `.env.example`, `test/socialYoutube.test.js`, `test/mcpReelImport.test.js`, `test/mcpSocialDrafts.test.js`, `test/support/mcpFakes.js`, docs above.
- Validation: `test/socialYoutube.test.js` 12/12 (OAuth authorize/callback/replay/denied/no refresh token/missing scope/pinned channel, refresh and invalid_grant, API error mapping and 308 ranges, metadata, upload + session-first + processing + resume + quota + rejected + retry, scheduler independence, YouTube-only). `test/mcpReelImport.test.js` "YouTube via MCP" 2/2 (connections, three platforms + preBranded + auto_now, YouTube failure isolated, retry never republishes Instagram, YouTube-only). Full `npm test` with FFmpeg: 1019, 1018 pass, 1 fail — the pre-existing `contentOpenAIImages` settings test (fails on `main` too). `npm run swagger` OK. All Google calls mocked; nothing uploaded.
- Limitations/follow-up: not run against Google yet (needs the env vars and Connect YouTube); a refresh token from a "Testing" consent screen lasts 7 days; whether uploads from this unverified API project stay private must be confirmed with the live private test; no YouTube thumbnail upload (YouTube picks the Short's frame); no CRM scheduling of YouTube on its own (it follows the post's publish).

## 2026-12-24

### Optional branding overlay for imported Reels + automatic publishing by trusted MCP clients

- Request/problem: Claude-generated Reels already carry the official Aquakart logo, so pre-branded MCP uploads must not get a second logo/website overlay; staff need an overlay ON/OFF switch in the CRM drawer with the preview matching what is published and the original MP4 kept. Trusted Claude MCP automation must be able to publish without manual approval (now or at a set time) behind a dedicated permission and a master switch, reusing the Instagram/Threads publishing, with validation, no duplicates, retries, status and logs in the CRM, and manual approval kept for every other workflow. No live publishing or new recurring schedules.
- Changes/result:
  - `aquakart_create_reel_upload` takes `preBranded`. Processing stores up to three versions under the post's reserved id: the original as uploaded, a plain version (the original kept byte-identical when it already meets the Reels spec, else encoded without overlay) and the branded one. Pre-branded uploads publish the plain version (branded optional); others publish the branded one (plain optional). An optional version that fails is recorded (`overlayError`), never blocks the import. Cleanup keeps every version.
  - CRM `PUT /v1/crm/social-posts/:id/reel/overlay` (`social.manage`) switches the video in use between stored versions (no render); an approved post returns to draft and a planned publish is cancelled. Views: `reel.external.preBranded`, `overlay {enabled, available, error, changedAt}`, `variants`.
  - Automatic publishing: scope `social:autopublish` → permission `social.autopublish` (no role has it by default); setting `social.autoPublish.enabled` (default off). `aquakart_create_reel_draft` and `aquakart_update_social_draft` take `publishMode` (`manual` | `auto_now` | `auto_scheduled`) and `publishAt`; refused before anything is created when the scope, the switch, Instagram or the time is missing (`INSUFFICIENT_SCOPE`, `AUTO_PUBLISH_DISABLED`, `VALIDATION_FAILED`). A ready draft is approved automatically (`review.auto`), scheduled through the existing `publishSchedule` (`auto`, `client`) and published by the existing job (one claim, never posted twice; retryable errors back off, at most 6 attempts; Threads after Instagram as before). Right before posting the job re-checks the switch and the blockers: off or blocked → back to draft for manual approval (`social.autopublish.held`). A post that isn't ready reports `publishMode.applied: false` and stays a manual draft.
  - CRM `POST /v1/crm/social-posts/:id/publish-mode/manual` (`social.review`) hands a pending automatic post back to people. Post views add `publishMode` and `log` (history). Audits `mcp.social.autopublish`, `crm.social.reel_overlay`, `crm.social.publish_mode_manual`.
  - MCP tool schemas/descriptions, server instructions, consent text and Swagger updated; new `docs/SOCIAL_AUTOPUBLISH.md`; `docs/{MCP_REEL_IMPORT,SOCIAL_DRAFTS,SOCIAL_REELS,MCP_WALKTHROUGH,PROJECT_MAP}.md` updated.
- Files: `src/services/mcp/{config,reelUploadTools,reelUploadSchemas,socialTools,socialSchemas,server,index}.js`, `src/constants/permissions.js`, `src/content/settings.js`, `src/models/socialPost.js`, `src/models/mcp/mcpReelUpload.js`, `src/social/{views,publishSchedule,cleanup,index}.js`, `src/social/reels/externalReel.js`, `src/controllers/crm/socialReels.js`, `src/routes/crm/socialPosts.js`, `src/docs/mcp.js`, `swagger-output.json`, `test/mcpReelImport.test.js`, docs above.
- Validation: `node --test test/mcpReelImport.test.js` 28/28 with FFmpeg on PATH (10 new: overlay kept-as-is / encoded / switch = published video / unavailable / default branded + cleanup; autopublish refusals with no draft, publish now once, scheduled + transient retry, master switch off holds, manual via MCP and CRM). Real FFmpeg: a compliant file is kept byte-identical, 720p60 is encoded, plain vs branded poster differs where the logo sits. Full `npm test`: 1005, 1004 pass, 1 fail — the pre-existing `contentOpenAIImages.test.js` "OpenAI images default to off" (also fails on `main`). `npm run swagger` OK. Instagram/Threads mocked; nothing published.
- Limitations/follow-up: not run against the live server; the switch is unavailable when the optional version failed to encode (reason shown); picture drafts take a publish mode only through `aquakart_update_social_draft`; the master switch stays off and no client has `social.autopublish` until staff grant it.

### MCP external reel import (finished videos from Claude Code into the CRM approval queue)

- Request/problem: let an MCP client (Claude Code) render a finished vertical Reel (animation, ElevenLabs voice-over, subtitles, music) outside the server and send it through the existing Aquakart MCP into the CRM approval queue, without replacing the creative engine, Instagram/Threads publishing, OAuth or the approval workflow; never lose or duplicate a rendered Reel; no live publishing in tests; daily scheduling stays off.
- Changes/result:
  - New scope `social:upload` (needs `social.manage`); tools `aquakart_create_reel_upload`, `aquakart_get_reel_upload`, `aquakart_create_reel_draft`; `aquakart_update_social_draft` accepts `reelUploadId` (replaces the video, removes approval, cancels a planned publish); `aquakart_get_social_draft` shows `reel.video` and `reel.external`.
  - Upload URL `PUT`/`HEAD /v1/mcp/reel-uploads/{token}`: one-time token (only its hash stored, never logged), streamed to disk, resumable with `Content-Range`, SHA-256 check, size and type limits, rate limited, owner checks on every read.
  - `src/social/reels/externalReel.js`: FFprobe checks (MP4/H.264, 9:16, 720×1280–2160×3840, 23–60 fps, 3 s–90 s, ≤ 100 MB, no rotation), the real logo from content settings plus `aquakart.co.in` on a plate inside the Reels safe area (fails `BRANDING_UNAVAILABLE`, never a generated logo), encode to 1080×1920 30 fps with the Reels profile, AAC copied when it meets the spec and transcoded otherwise, silent allowed, re-checked with `checkReelProbe`, cover frame.
  - `AquaMcpReelUpload` model (status, leases, attempts, TTL purge); in-process processing after the last byte plus recovery by the `social-reel-render` job (3 attempts, 1 min / 5 min backoff, temp sweep).
  - Social posts: `reel.external` and a unique index on its `sourceSha256`; video stored under the reserved post id so the cleanup sees its owner; drafts never re-rendered (`REEL_EXTERNAL` on Reel settings, Render again, slide editor); an imported Reel with its own audio isn't blocked by the silent-Reel setting.
  - Swagger for the upload URL; new guide `docs/MCP_REEL_IMPORT.md` (flow, schemas, curl resume, Claude Code permission allowlist, AUTH_REQUIRED handling, env vars, deploy/rollback).
- Files: `src/models/mcp/mcpReelUpload.js`, `src/models/socialPost.js`, `src/social/reels/{externalReel,ffmpeg,reels,slideEditor}.js`, `src/social/{index,views}.js`, `src/services/mcp/{reelUploadTools,reelUploadSchemas,socialTools,socialSchemas,store,server,config,index}.js`, `src/services/scheduler/actions.js`, `src/routes/mcp.js`, `src/docs/mcp.js`, `swagger-output.json`, `test/mcpReelImport.test.js`, `test/support/mcpFakes.js`, `docs/{MCP_REEL_IMPORT,SOCIAL_DRAFTS,SOCIAL_REELS,MCP_WALKTHROUGH,PROJECT_MAP}.md`.
- Validation: `node --test test/mcpReelImport.test.js` 18/18 pass with FFmpeg on PATH (branded narrated, copied-audio 720p60 and silent samples; landscape and garbage refused). Local HTTP end-to-end with the real router and curl: whole upload, cut-off + `HEAD` + documented resume, checksum, 415/404, no token in logs: 9/9. Full `npm test`: 985 pass, 1 fail, 9 skipped; the failure (`contentOpenAIImages.test.js` "OpenAI images default to off") also fails on a clean checkout of `main`. `npm run swagger` OK. Instagram/Threads mocked; nothing published, no live database or Cloudinary used.
- Limitations/follow-up: not yet run against the live server; partial uploads don't survive a redeploy unless `MCP_REEL_UPLOAD_DIR` is on a mounted volume; single instance assumed for resumable ranges. Daily scheduling of imported Reels stays off until the end-to-end acceptance passes.

### CRM Environment: show the values the server uses

- Request/problem: in the new CRM's Settings → Environment, see the current value of each key the server uses.
- Changes/result: `/v1/crm/env/reveal` returns the values the running server uses for the listed keys to admins, audited, never cached; secrets stay masked until revealed.
- Files: `src/controllers/crm/aquaEnv.js`, `src/routes/crm/aquaEnv.js`, `src/services/aquaEnv.js`, `src/docs/aquaEnv.js`, `test/aquaEnv.test.js`, `swagger-output.json`.
- Validation: aquaEnv tests 8/8; `npm run swagger` OK.
- Limitations/follow-up: None.

## 2026-12-20

### Premium cinematic social creatives V3 (topic subjects, cinematic layout, animated slide Reels)

- Request/problem: user's "Premium Cinematic Social Creatives V3" spec: topic-specific pictures (cats → softener + cat + bowl, resin → resin beads, tank scaling → tank + deposits…), text on at most 15 % of the canvas, the brand palette, a magazine-style photo card, slide 1 with headline left / aquakart.co.in centre / real logo right, slide 2 with its own photo, answer and 2–3 points, a 10 % logo watermark behind the text, FFmpeg animation with the logo, watermark and domain stationary, and no silent fall back to a single-picture Reel.
- Changes/result:
  - `src/content/creative/topics.js` (new): `requiredSubjects` from title, keyword, summary, category and excerpt (up to 4; animals only when the title or keyword names them). Added to the direction prompt, kept on `direction.required`, written into the art prompt ("MUST CLEARLY SHOW…", "No animals or pets.") and checked by the visual check (`required[]`; missing subjects fail the picture).
  - `src/content/creative/cinematic.js` (new, layout v4): blurred back from the same photo, rounded photo card with shadow and subject-aware cover crop (zoom ≤ 1.35×), local scrim behind the text only, bottom row (eyebrow + headline left, domain centred, real logo right), body (answer + points) above it, logo watermark at alpha × 0.10. Checks: text share ≤ 15 %, picture ≥ 85 %, watermark opacity, domain present and inside the safe area, rounded corners, plus logo integrity, contrast against plate + watermark and safe margins. Text that doesn't fit throws `TEXT_OVERFLOW` (never shrunk).
  - Setting `social.creative.layout` (`cinematic` default, `editorial` keeps v3). Feed/square/Reel pictures and slides use it; validate adds the new rows.
  - Slides: `layout` on slide sets (in the config hash only when cinematic), transitions `mask_reveal` (new default) and `wipe_up`, cinematic slide content, `cinematicSetProblems` (≥ 2 slides, slide 2 must not repeat slide 1). Cinematic slide 2 tries its own photo, then the close-up; a reuse crop is flagged.
  - `buildCinematicSlideshowArgs` / `renderCinematicSlides`: separate layers animated with eased zoom/drift, a settle-in on the card, staggered text reveals, xfade transitions; watermark per slide at the same place, domain + logo overlaid once over the whole Reel.
  - No silent fallback: a failed slide review retries the brand stage (`SLIDES_NOT_READY`, stored pictures reused); otherwise the draft is flagged `NEEDS REVIEW:` (warning, `needsReview`, notes) with no Reel prepared. `prepareReel` no longer swaps a refused slide Reel for a single picture.
  - `npm run creative:cinematic` (`src/scripts/cinematic-samples.js`, stand-in scenes in `src/scripts/lib/cinematicStandIns.js`): six test topics in all frames plus real FFmpeg slide Reels with `--video`; no paid call.
- Files: `src/content/creative/{topics,cinematic,slides,direction,artPrompt,visualCheck}.js`, `src/content/channels/instagram/{stages,slides,prompts}.js`, `src/content/settings.js`, `src/social/index.js`, `src/social/reels/{ffmpeg,renderer,reels,settings,slideEditor}.js`, `src/scripts/cinematic-samples.js`, `src/scripts/lib/cinematicStandIns.js`, `package.json`, `swagger-output.json`, `test/{creativeCinematic,contentCreativeV2,contentSlides}.test.js`, `test/media/reelsFfmpeg.media.test.js`, `docs/{SOCIAL_CREATIVE,SOCIAL_SLIDES,PROJECT_MAP}.md`.
- Validation: `node --test` (whole suite) 976 tests, 957 pass, 0 fail, 19 cancelled (the existing network-dependent OpenAI tests). `npm run creative:cinematic -- --video` with the real white logo file rendered all six topics with no failed check (slide text 3–10 %) and six silent 1080×1920 slide Reels. `npm run swagger` (only defaults changed). No paid API call, nothing stored or published.
- Limitations/follow-up: samples use illustrated stand-in art (photo hosts aren't reachable here); not run against live GPT Image, Claude or Cloudinary. Single-picture Reels (slides off) still zoom one band of the flat picture, so the watermark moves with it there. `fade_navy` dims the watermark briefly during the transition. Existing posts are unchanged.

## 2026-12-19

### Aureon Music API: licensed music mixed into silent Reels, with silent fallback

- Request/problem: user wants the deployed Aureon Music REST API used directly as the main music provider for new automated Reels: Aquakart renders the silent Reel, asks Aureon for a suitable track, Aureon mixes it into the same video, Aquakart validates and stores it and releases Aureon's files. Music must stay optional (no track, bad key, service down or a failed render keep the silent Reel), never block approved content, never regenerate paid artwork, and the API key must never reach the CRM. Existing audio records are kept.
- Changes/result:
  - `src/social/audio/aureonMusic.js` (new): Aureon client (`/api/v1/music`). Covers health, stats, categories, tracks, track, preview, recommend, render (`Idempotency-Key`), job, delete job, usage and download. Bearer key plus optional Cloudflare Access headers; per-request timeout; no redirects; brief retries on 429/5xx with `Retry-After`; errors mapped to codes without the key. The download comes from Aureon's origin only, within 150 MB, and is checked against its SHA-256 and size.
  - Settings: secrets `aureon_music_{base_url,api_key,cf_client_id,cf_client_secret,timeout_seconds}` (write-only, env fallbacks `AUREON_MUSIC_*`); provider test `aureon` (health plus commercial track count); `social.music` (provider, autoSelect, silentFallback, renderWaitSec, volume, brandTone).
  - `src/social/reels/music.js` (new): recommend or a manual pick (must be ready and cleared for commercial use), render in video mode, poll, download, FFprobe check with an audio stream required and loudness checked, release on failure. Never throws.
  - Reels: `config.music` (part of the render hash only when set). `renderNext` mixes after the silent upload; a mixed result replaces and deletes the silent copy and releases the Aureon job; failures keep the silent video and record `reel.render.music` with the reason (or, with `silentFallback` off, fail with `MUSIC_UNAVAILABLE` and retry). `saveReel` takes manual Aureon tracks; automatic mode uses Aureon when it is set up.
  - CRM routes `/v1/crm/social-posts/audio/aureon/{status,categories,tracks,tracks/:id,recommend}`; signed preview proxy `/v1/social/audio/aureon/:trackId/preview` (Range supported, key stays on the server); `reel.render.music` in the post view; the published track is recorded in `campaign.audio`.
- Files: `src/social/audio/aureonMusic.js`, `src/social/reels/music.js`, `src/content/providers/aureon.js`, `src/controllers/crm/aureonMusic.js` (new); `src/content/settings.js`, `src/content/providers/index.js`, `src/social/reels/{reels,renderer,settings}.js`, `src/social/{index,views}.js`, `src/models/socialPost.js`, `src/routes/crm/socialPosts.js`, `src/routes/socialAudioStream.js`, `swagger-output.json`, `test/aureonMusic.test.js` (new), `docs/SOCIAL_MUSIC.md` (new), `docs/PROJECT_MAP.md`.
- Validation: `node --test test/aureonMusic.test.js` 18/18 pass (fake Aureon; no network). Full `npm test`: 961 tests, 942 pass, 0 fail, 19 cancelled (the existing tests that need network). `npm run swagger` regenerated (6 new operations). Nothing was sent to a live Aureon, Cloudinary or Instagram; nothing was published.
- Limitations/follow-up: needs the Aureon base URL and key stored in Providers & keys, plus the Cloudflare token if Access is on. Aureon must allow `res.cloudinary.com` in `MUSIC_FETCH_HOSTS`, or every mix falls back to silent. Encoding profiles other than High fail our check and stay silent. Not tested against the live Aureon.

### Social creative composition v3: bigger photo, lower and shorter fade, subject-aware placement

- Request/problem: user wants the automated social pictures to show about 75 % photograph, the title/description/logo group lower with less empty space at the bottom, the dark fade starting much lower with a shorter smooth ramp, faces, pets and products never darkened needlessly, the same typography, navy and accent colours, title and the original logo in one row, and safe margins for Reels and Stories, for the whole pipeline.
- Changes/result:
  - `src/content/creative/subjects.js` (new): subject list from the picture check (plus the product box), a local estimate of the busy area when there are no boxes, the fade curve (`overlayAt`), and `placeArtwork` (scale, zoom up to 1.2×, shift) that keeps weighted faces, products and pets out of the dark part of the fade.
  - `editorial.js`: composition v3 (`COMPOSITION_VERSION = 3`; `CREATIVE_VERSION` stays 2 for the CRM). Content block anchored to the bottom margin; fade computed from the text block (`fadeFor`), short smootherstep ramp to 86 % navy above the eyebrow, solid behind the headline; inset placed above the words and kept off faces, products and pets; `layout.metrics` (photoArea, photoClear, emptyBelow, subject fates), `layout.fade`, `checks.subjects` (information only).
  - `system.js`: bottom margins 44/48 px for square/feed, per-frame `fade` settings, 9:16 safe area top 14 %, bottom 20 %, sides 6 % / right 12 % (Reel action column).
  - Picture check asks Claude for `subjects` (faces, people, pets, products, other); Instagram stages, slide Reels, the slide editor and the samples script pass them on. Slides keep their top-anchored layout and shared logo row.
  - Measured on 8 photographs (portrait, face low, dog, dog low, cat, sports action, building, still life): text top 0.693 → 0.730 of the height on feed, 0.641 → 0.671 on square, 0.577 → 0.578 on 9:16; fully clear photo 0.46 → 0.59 (feed), 0.42 → 0.53 (square), 0.36 → 0.46 (9:16); empty space below the words 7.3 % → 3.6 % (feed); faces covered 0 % in every case; contrast ≥ 9.4:1; all logo, contrast and margin checks passed.
- Files: `src/content/creative/{subjects,editorial,system,visualCheck,slides}.js`, `src/content/channels/instagram/{stages,slides}.js`, `src/social/reels/slideEditor.js`, `src/scripts/creative-samples.js`, `test/contentComposition.test.js` (new, 6), `docs/SOCIAL_CREATIVE.md`.
- Validation: `node --test test/contentComposition.test.js test/contentCreativeV2.test.js test/contentSlides.test.js` → 31 pass; `npm test` → 943 tests, 924 pass, 0 fail, 19 cancelled (network tests, as before). Before/after sheets rendered locally from public sample photographs with hand-marked subject boxes and a stand-in logo (Cloudinary, Anthropic and OpenAI are blocked here); no paid calls, nothing uploaded or published.
- Limitations/follow-up: the 9:16 frame keeps the bottom 20 % plain navy because the Reel caption and Story reply bar cover it. Subject boxes come from the picture check, which is one Claude call per picture as before (no extra call); pictures checked before this change use the local estimate. A subject at the very bottom of a wide photo (a ball at a player's feet) can still sit in the fade; `checks.subjects` reports it. No existing post is re-rendered.

### Content Calendar: unified calendar, forecasts, festival calendar, budget views and limits

- Request/problem: user wants Blog Automation to become a central Content Calendar. It should cover:
  - every content type
  - overview, month, week, day, agenda, pipeline, budget and history views
  - future jobs for 7/30/60/90 days and custom ranges, without creating records or spending credits
  - a festival calendar with year-specific and fixed dates
  - cost forecasting and weekly/monthly limits with 80/95 % alerts
  - occurrence-level schedule actions that change the real scheduler, with no duplicate scheduler or ledger
- Changes/result:
  - New read model, `src/content/calendar/`:
    - `forecast.js`: projections with the dispatcher's own job keys; existing keys are left out; cost estimates with unknown parts marked unavailable; pipeline labels mapped from existing statuses.
    - `items.js`: one item shape for jobs, posts, blogs and projections; shared filters.
    - `service.js`: items, overview, budget, forecast, history and festivals.
    - `service.js` also has the occurrence actions skip, restore and move.
    - `sources.js`: the Mongo queries.
  - Routes `GET /v1/crm/content-automation/calendar{,/overview,/budget,/forecast,/history,/festivals}` (settings.read) and `POST …/calendar/occurrences/{skip,restore,move}` (settings.manage, audited). Controller: `src/controllers/crm/contentCalendar.js`.
  - Festivals: new optional fields `category`, `recurrence` (`fixed` yearly; `once` is the default for lunar dates), `leadDays`, `postAt`, `style` and `dateSource`. The dispatcher uses the per-festival lead days and post time and the yearly dates. The style is added to Claude's note.
  - Content jobs: new field `timesPinned`. A job moved in the calendar is no longer moved or dropped by slot setting changes (`untouched` in `queue/mongoStore.js` and the test fake).
  - Image budget:
    - New optional limits `weeklyUsd` and `monthlyUsd`. `images/service.js` refuses a paid picture that would pass one (`WEEKLY_LIMIT` / `MONTHLY_LIMIT`) before anything is sent.
    - New store method `periodSpend` (Mongo and memory).
    - New HTTP codes for the two limits in `aiHttpErrors` and the social posts controller.
  - Date helpers `weekStart`, `monthStart` and `monthEnd` moved into `lib/time.js`.
  - New indexes:
    - social posts: `publishSchedule.at`, `publishedAt`, `createdAt`
    - content jobs: `{status, finishedAt}`
    - image ledger: `day`, `jobKey`
- Files: `src/content/calendar/*`, `src/controllers/crm/contentCalendar.js`, `src/routes/crm/contentAutomation.js`, `src/content/{dispatcher,settings}.js`, `src/content/lib/time.js`, `src/content/images/{service,store}.js`, `src/content/queue/mongoStore.js`, `src/models/content/{contentJob,imageGeneration}.js`, `src/models/socialPost.js`, `src/controllers/crm/socialPosts.js`, `src/utils/aiHttpErrors.js`, `test/contentCalendar.test.js` (new, 13), `test/support/contentQueueFakes.js`, `docs/CONTENT_CALENDAR.md` (new), `docs/PROJECT_MAP.md`, `swagger-output.json`.
- Validation:
  - `node --test test/contentCalendar.test.js`: 13/13 pass (includes `forecast?assumeEnabled=1`, used by the CRM before resuming automation).
  - `npm test`: 936 tests, 917 pass, 0 fail, 19 cancelled. The cancelled tests are the network-dependent `contentOpenAIImages` tests, the same as before.
  - `npm run swagger` succeeded.
  - All tests use in-memory records; no provider was called and nothing was published.
- Limitations/follow-up:
  - Claude token usage is not recorded, so Claude costs show as unavailable.
  - LinkedIn is not integrated.
  - The weekly and monthly limits are checked just before the atomic reserve, so simultaneous requests could pass one by a picture.
  - Per-festival format, audio and platforms follow Settings → Social media.
  - Not run against a live database.

### Multi-slide educational Reels: answer on slide 1, takeaways on slide 2, FFmpeg transitions, CRM slide editing

- Request/problem: user wants automated educational Reels as 2 slides by default (slide 1: topic headline with the concise answer under it; slide 2: 2-3 practical takeaways from the blog with a quiet CTA), Claude writing the words and picture choices, GPT Image making photographs only, all typography, logo and motion by the app/FFmpeg (crossfade, subtle zoom, parallax, gentle text entrance, stationary original logo), 12-15 s with configurable durations, every slide validated, audio never blocking, reuse of artwork before paying for more, and CRM previews/editing/reordering/new picture per slide/transition choice, keeping the single-picture Reel and the approval/publishing flow.
- Changes/result:
  - `src/content/creative/editorial.js`: `renderEditorial` split into `composeEditorialLayers` (plate, transparent text layer, logo layer, measured layout; points with bullets and a CTA; anchor "top" with a fixed logo row) and `finishEditorial`; single pictures unchanged (pixel diff 0.002 against the earlier renders).
  - New `src/content/creative/slides.js`: limits, `normalizeSlides`, `safeCta`, `totalDuration`, `slidesDigest`, `composeSlides` (logo row fixed by slide 1), `slideCheckRows`. `visualCheck.js`: `reviewSlides` (one Claude vision call over all slides: relevant, readable, accurate).
  - FFmpeg (`ffmpeg.js`): `slideTimeline`, `buildSlideshowArgs` (per-slide plate with zoom / parallax / still, text layer fading and rising in, xfade or concat, logo overlaid last, optional audio or silent track); shared `outputArgs`. `renderer.renderSlides` checks the MP4 like any Reel.
  - Reels: `config.mode` (`single` | `slides`), slides and transition in the config hash only for slides; slide Reels never wait for audio and render silent if the track is unavailable; `reel.coverOffsetMs` 1500 sent as `thumb_offset`; `reel.singleConfig` / `reel.slidesConfig` keep the other mode; publish blockers skip audio rules for slides.
  - Pipeline (`channels/instagram/slides.js`, `stages.js`, `prompts.js`): plan carries the blog summary/highlights/excerpt; Claude writes slide words (`squareSlidesSchema`); value slide pictures from a free close-up, an optional own GPT photo (`<job>:slide<N>-image:v0`, checked once, `extraPictures`) or a free wider crop; slides finished, checked and reviewed; any failure keeps the single-picture Reel with a warning; `prepareAutomatedReel` saves slide mode (falls back to single) and stores `campaign.slideDirection`. `photoOutput` takes a ledger `keyTag`.
  - CRM API (`slideEditor.js`, `socialReels.js`, routes): `POST /:id/reel/slides/preview`, `POST /:id/reel/slides/:slideId/art` (detail / reuse / paid photo with requestId), `PUT /:id/reel/mode`; edits saved with `PUT /:id/reel`. Reel view adds `mode`, `coverOffsetMs`, `slidesAvailable`, `slidePhotos`. New error statuses.
  - Settings `social.reels.slides` (`enabled`, `count` 2-3, `slideSec`, `transition`, `transitionSec`, `extraPictures`).
- Files: `src/content/creative/{editorial,slides,visualCheck}.js`, `src/content/channels/instagram/{slides,stages,prompts}.js`, `src/content/settings.js`, `src/social/reels/{ffmpeg,renderer,reels,settings,slideEditor}.js`, `src/social/{index,views}.js`, `src/models/socialPost.js`, `src/services/mcp/{instagramGraph,instagramTools,socialTools}.js`, `src/controllers/crm/{socialPosts,socialReels}.js`, `src/routes/crm/socialPosts.js`, `swagger-output.json`, `test/contentSlides.test.js` (new, 11), `test/socialReels.test.js` (+4), `test/support/mcpFakes.js`, `docs/SOCIAL_SLIDES.md` (new), `docs/SOCIAL_CREATIVE.md`, `docs/PROJECT_MAP.md`.
- Validation: `node --test test/contentSlides.test.js` 11/11; slide cases in `test/socialReels.test.js` 4/4; `test/contentCreativeV2.test.js` 14/14. `npm test`: 924 tests, 905 pass, 0 fail, 19 cancelled (all in `contentOpenAIImages.test.js`, which needs network; same as before). Real FFmpeg render of a 2-slide Reel with stand-in art and logo: 13.27 s, 1080x1920 H.264 High 4.1, silent AAC, keyframe gap 2 s, 893 KB, ~23 s to render; all slide checks pass (contrast 12-17:1, logo pixel diff 0.84). `npm run swagger` adds the 3 routes. No Claude, GPT Image, Cloudinary or Meta call was made; nothing was published.
- Limitations/follow-up: Claude's slide words and review and GPT Image slide photos were not run live. Only Reels made by Blog Automation have slides (a hand-made picture post has no text-free photo to build slides on). The hook stays first: reordering moves value slides. The CRM needs its update to show the slide editor.

### Social creative system v2: creative direction, editorial navy layout, visual check, still-text Reel motion

- Request/problem: user wants the automated social pictures (blog posts, festivals, Image studio) to look like a premium Aquakart campaign: Claude chooses a topic-aware composition, products shown accurately (catalogue references), people only when needed, a dark navy editorial layout with the headline left and the real logo right, a visual check before a picture is ready, aspect-aware 1:1 / 4:5 / 9:16 output and Reel motion that keeps text and logo still, without changing blog banners, approvals, publishing, cleanup or cost controls.
- Changes/result:
  - New `src/content/creative/`: `system.js` (version 2, palette, 8 composition styles, product look library, frames), `direction.js` (Claude direction schema/prompt block, normaliser, catalogue-id filter, legacy concept conversion), `artPrompt.js` (aspect-aware GPT Image prompt, no text/logos, people only when needed, retry notes), `editorial.js` (sharp renderer: artwork fading into navy, optional detail inset cut from the same artwork, eyebrow/serif headline/rule/subline left, real logo right; measures logo integrity, text contrast and safe margins), `visualCheck.js` (Claude vision check with pass/fail rules and product/detail boxes; composite check rows).
  - Instagram stages (`channels/instagram/stages.js`, `prompts.js`): v2 write/image/brand/validate for square, festival and studio channels; catalogue photos sent as references (OpenAI edits, max 2); rejected pictures re-made up to `social.creative.maxImageTries` (default 2) with new ledger keys; blog posts fall back to the illustration, festival/studio fail with `VISUAL_CHECK_FAILED`; validate adds logo/contrast/safe-margin/visual-check rows. Older jobs/concepts keep their layout (`isEditorial`).
  - `repo.loadProductRefs`; `loadBlogForBanner` also reads `product`/`relatedProducts`. `claudeJson` accepts images. `banner.js` exports its text helpers and takes an optional line spacing (banners unchanged).
  - Settings `social.creative` (`editorial`, `productReferences`, `visualCheck`, `maxImageTries` 1-3).
  - Reels: `campaign.creativeVersion/composition/motionArea` on SocialPost; `prepareAutomatedReel` sets the zoom Claude chose for editorial artwork; `motionRegion` + region-only zoompan/overlay in `ffmpeg.js` (renderer passes `motionArea` only while the post shows that artwork).
  - Image studio view: `concept.direction`, `concept.creativeVersion`, `visualCheck` (score, warnings, rejected pictures), `catalogueReferences`.
  - `src/scripts/creative-samples.js`: offline render of 8 sample topics in 3 frames with placeholder art.
- Files: `src/content/creative/{system,direction,artPrompt,editorial,visualCheck}.js`, `src/content/channels/instagram/{stages,prompts}.js`, `src/content/channels/blog/repo.js`, `src/content/lib/{banner,photo}.js`, `src/content/providers/claude.js`, `src/content/settings.js`, `src/content/studio.js`, `src/models/socialPost.js`, `src/social/index.js`, `src/social/reels/{ffmpeg,renderer,reels}.js`, `src/scripts/creative-samples.js`, `test/contentCreativeV2.test.js` (new, 14), `test/contentInstagramPhotos.test.js`, `test/contentImageStudio.test.js` (pinned to the earlier layout), `docs/SOCIAL_CREATIVE.md`, `docs/PROJECT_MAP.md`, `docs/IMAGE_GENERATION.md`.
- Validation: `node --test test/content*.test.js test/social*.test.js test/mcpSocialDrafts.test.js test/mcpInstagram.test.js` → 334 tests, 315 pass, 0 fail, 19 cancelled (all in `contentOpenAIImages.test.js`, same on main: one test stalls without network; the file passes 22/22 with `--test-skip-pattern="timeout after sending"`). `node src/scripts/creative-samples.js` → 8 topics × 3 frames, all composite checks pass. Real FFmpeg render of a 9:16 editorial Reel with zoom: text band difference between first and last frame 0.63 (encoding noise) vs 7.3 in the picture area. No Claude, GPT Image or Cloudinary call was made; nothing was published.
- Limitations/follow-up: the Claude visual check and GPT Image prompts were not run live (no paid calls; Anthropic/OpenAI/Cloudinary unreachable here); sample renders use placeholder artwork and a stand-in logo. Each check is one extra Claude call with an image; a rejected picture costs one more paid picture (at most `maxImageTries`). The studio's pre-queue cost estimate doesn't include reference images. CRM shows the new fields only after the CRM update.

## 2026-12-16

### Threads: connection from the stored token, renewal, Meta callbacks, cross-posting

- Request/problem: user configured `THREADS_ACCESS_TOKEN`, `THREADS_APP_ID`, `THREADS_APP_SECRET` and `THREADS_REDIRECT_URI` in aqua-env and wants Threads connected from the stored token (no new login), automatic token renewal, Meta's deauthorize and data deletion callbacks, and approved Instagram pictures/Reels cross-posted to Threads with independent state, retries and cleanup, keeping Instagram unchanged.
- Changes/result:
  - Auth: `readThreadsConfig` (`src/social/meta/config.js`); Threads Graph client (`threadsGraph.js`, graph.threads.net v1.0); `threadsAuth.js` verifies a token (`/me` for id + username, `debug_token` best effort for validity/app/scopes/expiry), completes OAuth (code → long-lived token, verified, then saved), and renews with `th_refresh_token` 15 days before expiry (lease on the connection row; the new token must be the same account before `THREADS_ACCESS_TOKEN` is replaced in aqua-env). `oauth.js` delegates `platform=threads` for authorize/callback/status/test and adds `renew`; the shared `/v1/social/meta/callback` handles both platforms (Threads returns `&platform=threads`; Instagram's return URL unchanged). `POST /v1/social/meta/renew` (settings.manage). New `SocialConnection` fields (issuedAt, lastRefreshedAt/AttemptAt/Error, refreshLockedUntil, deauthorizedAt).
  - Stored token verified automatically: the minute publish job runs `verifyIfNeeded()` (once per new token fingerprint; failed checks repeated at most every 30 min). Daily job `social-threads-token` (03:17 IST) verifies and renews.
  - Meta callbacks (`appCallbacks.js`, model `meta_app_callbacks`): `POST /v1/social/meta/deauthorize`, `POST /v1/social/meta/data-deletion` (answers `{ url, confirmation_code }`), `GET /v1/social/meta/data-deletion/status?code=` (HTML or JSON). `signed_request` verified with HMAC-SHA256 against META_APP_SECRET or THREADS_APP_SECRET (timing-safe, 24 h max age). Only a hash of the user id is stored.
  - Publishing: `post.threads` (state, attempts, container/media ids, permalink, text sent, errors) and `post.threadsOnPublish`; setting `social.threads.crossPost` (default off). `afterPublished` queues Threads like the Story; `threadsPublisher.js` publishes in the minute job after Stories with the Story publisher's never-twice rules (container saved first, saved media id only verified, PUBLISHED containers reconciled or marked uncertain). Caption within 500 characters (`threadsText.js`: hashtags dropped first, then a word-boundary cut); non-JPEG/PNG or > 8 MB pictures use a Cloudinary JPEG delivery URL. CRM routes `PUT /v1/crm/social-posts/:id/threads-option`, `POST /:id/threads/retry`, `POST /:id/threads/skip`; post views and the MCP output schema carry `threads` / `threadsOnPublish`. Notifications for Threads success/failure.
  - Cleanup: `destinationsDone` waits for Threads `published` or `skipped` (older posts without `threads` unaffected); reconciliation protection reads `threads`.
  - `metaErrors.sanitizeText` also redacts Threads tokens (`TH…`) and `client_secret=`.
  - Docs: `docs/SOCIAL_THREADS.md` (new), `docs/SOCIAL_META_OAUTH.md`, `docs/PROJECT_MAP.md`, `.env.example` (THREADS_* names), `src/docs/socialMetaOAuth.js`; `swagger-output.json` regenerated (the committed file was already stale: regenerating the untouched code changed ~3000 lines; this change adds 7 operations and removes none).
- Files: `src/social/meta/{config,oauth,threadsAuth,threadsGraph,threadsServices,appCallbacks}.js`, `src/social/{threadsPublisher,threadsText,index,views,cleanup}.js`, `src/models/social/{socialConnection,metaAppCallback}.js`, `src/models/socialPost.js`, `src/routes/socialMetaOAuth.js`, `src/routes/crm/socialPosts.js`, `src/controllers/crm/socialReels.js`, `src/services/mcp/{store,socialTools,socialSchemas,metaErrors}.js`, `src/services/scheduler/{actions,index}.js`, `src/content/settings.js`, `src/docs/socialMetaOAuth.js`, `swagger-output.json`, `test/socialThreads.test.js`, docs above.
- Validation: `node --test test/socialThreads.test.js` 20/20 pass (unit + HTTP with in-memory fakes). `npm test`: 891 tests, 871 pass, 1 fail, 19 cancelled; the same 1 failure (`test/invoiceViews.test.js`) and 19 cancellations (`test/contentOpenAIImages.test.js`) occur on the untouched code. `mcpSocialDrafts.test.js` caught the new view fields against the strict MCP output schema (fixed). Prettier clean on changed files. Dependencies installed without `pg-sdk-node` (PhonePe registry blocked in this environment); package files unchanged.
- Limitations/follow-up: not deployed and no live call to Meta/Threads was made (no network access to graph.threads.net here, and the stored token was not read): the stored token's verification, account id and username happen on the server at the first publish-job run after deploy. No test post was published. Register the deauthorize/data deletion URLs in the Meta App Dashboard. Endpoint behaviour follows Meta's Threads API docs as of this date; `debug_token` on graph.threads.net is treated as optional.

### Tests: invoice view links test matched to the PO/quotation links; missing cases added

- Request/problem: `npm test` on main always had one failure, `test/invoiceViews.test.js` ("builds separate admin and customer invoice destinations from one id"). Commit 2f826d3 ("Add shared invoice quotation and PO view links") made `buildInvoiceViewLinks` return `documentId` and `documentType` as well, on purpose, and added PO and quotation links, but the test still expected the old three fields and nothing tested the new links.
- Changes/result: the test now expects the current shape, and new cases cover: a PO invoice (`po: true`) linking customers to `/po/:id` while staff stay on `/admin/invoice/:id`; quotation links; trimmed, URL-encoded ids and a case-insensitive type; unknown document types and missing ids refused. No source change.
- Files: `test/invoiceViews.test.js`.
- Validation: `node --test test/invoiceViews.test.js` 5/5 pass. Full `npm test`: 895 tests, 888 pass, 0 fail, 7 skipped (the Docker Reel FFmpeg tests, which run in GitHub Actions). `npm test` rewrites `swagger-output.json` formatting; restored, not committed.
- Limitations/follow-up: the tests assume the default origins (no `INVOICE_CUSTOMER_ORIGIN` / `INVOICE_ADMIN_ORIGIN` in the test environment), as the old test did.

## 2026-12-15

### Products: "Fill with Claude" copy, "Create with GPT Image" pictures, SEO apply

- Request/problem: user wants Add Product to offer Claude-written content and a clean GPT Image product picture (both: clean up a real photo, or generate from text), with Claude also writing the product page SEO.
- Changes/result:
  - `POST /v1/crm/ai/product-fill` (`products.manage`): one Claude call (`createClaudeJson`, zod `productFillSchema`) returns description HTML (sanitised to p/h3/h4/ul/ol/li/strong/em/b/i/br, no attributes), keywords and SEO copy from the form's title/brand/category/keywords/SKU/description/note. Never prices, stock or specs that weren't given. Saves nothing; audit `product.claude_fill`.
  - `GET /v1/crm/ai/product-image`: GPT Image readiness, problems, budget left, pictures today and the price of each mode. `POST /v1/crm/ai/product-image` `{ requestId, mode: "cleanup"|"generate", title, ... , photo? }`: `cleanup` sends the staff photo (data URL, or an existing res.cloudinary.com photo through the trusted download) to `imageService.edit` with a "keep the exact product, white studio background" prompt; `generate` calls `imageService.generate` with a "plain, unbranded, no logos or text" prompt. Both use the shared paid image service (switch, $ cap, daily limit, ledger, idempotency key `product:<mode>:<requestId>`), 1024×1024, stored on Cloudinary. The product only gets the picture if staff add it and save. Audit `product.gpt_image`.
  - `POST /v1/admin/seo/claude-apply` (`seo.manage`): saves reviewed SEO copy for one page (the CRM calls it after the product saves), built like a fill (`buildSeoFromCopy` → `mergeSuggestion` mode `all` with the SEO model's limits so staff edits aren't cut). Audit `seo.claude_apply`.
  - `src/utils/aiHttpErrors.js`: shared Claude / image failure → HTTP mapping (`CLAUDE_*`, `IMAGES_OFF`, `IMAGE_BUDGET_CAP`, `IMAGE_DAILY_LIMIT`, `IMAGE_FAILED`); the SEO fill controller uses it too.
- Files: `src/services/productAi.js` (new), `src/controllers/crm/productAi.js` (new), `src/utils/aiHttpErrors.js` (new), `src/routes/crm/ai.js`, `src/services/seoClaudeFill.js` (`buildSeoFromCopy`, `seoCopySchema`, merge `limits`), `src/controllers/seo.js` (`claudeApplySeo`), `src/routes/crm/seo.js`, `test/productAi.test.js` (new, 11).
- Validation: `npm test` 819: 811 pass, 7 skipped, 1 failure = the existing `test/invoiceViews.test.js` case. Router import lists the new routes. No Claude or OpenAI calls, no database writes. (`npm test` rewrites `swagger-output.json` formatting; restored.)
- Limitations/follow-up: needs deploy with the CRM branch. GPT Image stays off until switched on in Blog Automation settings (the image service enforces it); there is no separate `useFor.products` switch. A product photo removed later deletes its Cloudinary asset, including a GPT one. The SEO apply needs the product to be in the storefront catalog under `product.<slug or title>`.

### SEO: "Fill with Claude" suggestions for incomplete and needs-SEO pages

- Request/problem: user wants an option in the CRM's SEO & Indexing Control Center that fills incomplete / needs-SEO pages with Claude's SEO, asking first.
- Changes/result: `POST /v1/admin/seo/claude-fill` (`seo.manage`) with `{ pageKeys: [1-10], mode: "missing"|"all", note? }`. One Claude call (`createClaudeJson`, key and model from content-automation settings, zod `seoFillSchema`) writes title, description, keywords and OG copy (Twitter copy mirrors OG). Canonical URL, robots, OG/Twitter image (the page's own photo) and JSON-LD (Product with brand/sku/gtin/mpn/price from the catalog, BlogPosting, CollectionPage, WebPage) are built from page data, so nothing is invented. `missing` fills only empty fields; `all` also rewrites the copy; a set canonical, robots or image is never replaced. Returns `{ items: [{ pageKey, label, seo, filled, missingImage }], failed, model, usage }` and **saves nothing**; staff approve in the CRM through the normal create/update. Audit `seo.claude_fill`. Claude failures map to 503/429/504/502 with `CLAUDE_*` codes.
- Files: `src/services/seoClaudeFill.js` (new), `src/controllers/seo.js` (`claudeFillSeo`), `src/routes/crm/seo.js`, `test/seoClaudeFill.test.js` (new, 8).
- Validation: `node --test test/seoClaudeFill.test.js test/seo.test.js test/aiSeoRefresh.test.js` 19 pass; `npm test` 808: 800 pass, 7 skipped, 1 failure = the existing `test/invoiceViews.test.js` case. Router import lists `post /claude-fill`. No Claude calls, no database writes.
- Limitations/follow-up: needs deploy with the CRM branch (AQUACRM25DEV feat/seo-claude-fill). Each request is one paid Claude call (Haiku by default). Static pages have no own picture, so they stay INCOMPLETE until an OG image is added by hand. `aiLocked` pages are not blocked here (staff ask explicitly and review).

### Image Studio: products are the main subject; humans in every picture; scene check fixed

- Request/problem: with "softener and sand filter in the image" the write step failed with "Scene too close to a recent post (63% alike)", and pictures that did get made missed the products (generic tanks). The whole scene, including the fixed product wording, was compared with recent scenes, and a retry asked Claude the same question; GPT Image got the scene buried inside a generic lifestyle prompt with no idea what the products look like.
- Changes/result: the studio concept now returns `subjects` (1-4 products with how each really looks), `people` (at least one person doing something with them) and a `scene` that names products only, so two posts about the same products are compared on place, people and action. The prompt carries a product look list (softener + brine tank, sand filter with multiport valve and gauge, iron filter, whole-house installation piped to the overhead/sump tank, RO). The GPT Image prompt for studio pictures leads with the products as the MAIN SUBJECT (fully in frame, sharp, not a generic tank, about half the picture), then the people (never blocking them), then the scene (`buildStudioPhotoPrompt`). A scene still too close to a recent one is asked again once within the attempt, naming that post. Subjects and people are stored with the concept and kept by "same concept" requeues; older concepts use the plain prompt. Still one paid picture per post.
- Files: `src/content/channels/instagram/{prompts,stages}.js`, `src/content/lib/photo.js`, `src/content/studio.js`, `src/models/content/contentJob.js`, `test/contentImageStudio.test.js` (+4, 1 replaced).
- Validation: `npm test` 800 tests: 792 pass, 7 skipped (Docker media), 1 failure = the existing `test/invoiceViews.test.js` case. No Claude or image calls, no production writes.
- Limitations/follow-up: the picture itself isn't checked for the products yet (vision QA and catalogue reference images are V3 M3); a second Claude ask may happen when a scene repeats (cheap, no picture cost).

### Image Studio: concepts with several products no longer fail on the scene length

- Request/problem: Image Studio posts from blogs kept failing at the write step with "Failed to parse structured output: scene: Too big: expected string to have <=400 characters" (attempt 1 of 3), especially with notes like "with softener and sand filter in the image". The studio reused the festival schema (scene max 400) and the prompt never stated the limit; the overrun repair only trims fields up to 300 characters, so every retry could fail the same way.
- Changes/result: own `studioSchema` with `scene` up to 1200 characters (`STUDIO_SCENE_MAX`); the prompt asks for 2-4 sentences and at most 700 characters (`STUDIO_SCENE_TARGET`), and when the team adds a note it asks for every named product to be clearly visible and recognisable. Festival and blog Instagram schemas are unchanged.
- Files: `src/content/channels/instagram/prompts.js`, `test/contentImageStudio.test.js` (+1).
- Validation: `node --test test/content*.test.js` 181 pass. No production writes, no Claude or image calls.
- Limitations/follow-up: needs deploy; failed studio jobs then succeed with Retry or New concept. Product-accurate subject planning and vision QA are V3 M3.

### Public catalogue: dealer price and reviewer emails no longer exposed

- Request/problem: the Phase A storefront audit found that anonymous `GET /v1/all-products` (any `query` except `ecom`), `/product/:id`, `/product-title/:title`, `/product?searchField=...`, `/products/:count`, `/category/:id`, `/category-title/:title`, `/subcategory-title/:title` and `/blog/:id` returned `dpPrice` (dealer price) for every product, and `GET /product/review/:id` returned each reviewer's email.
- Changes/result: new `isAdminRequest(req)` in `src/middleware/user.js` returns true only for a valid, unrevoked token of an active admin and never sends a response. `getAllProducts` keeps `dpPrice` only when the caller is such an admin and `query` is not `ecom` (the CRM's `query=crm` call with its admin token is unchanged); everything else gets products through `publicProduct`/`publicProducts` (`src/utils/publicProduct.js`), which drop staff-only fields. Public reviews no longer populate or return `email`; the name falls back to first/last name, then "Anonymous". Response shapes are otherwise unchanged. Admin routes, `crm/stock` valuations and the MCP store are untouched.
- Files: `src/middleware/user.js`, `src/utils/publicProduct.js`, `src/controllers/{product,category,sub-category,blog}.js`, `test/publicProductPrivacy.test.js`, `docs/PROJECT_MAP.md`.
- Validation: `node --check` on changed files; `node --test test/publicProductPrivacy.test.js` 6/6 pass, and 5 of 6 fail against the previous controllers (the helper unit test is the exception); `node --test` on catalogCrmContract, blogRoutesRegression, mcpCatalogTools, productReferences, sessionRevocation, invoiceAccessMiddleware, routeGroups plus the new file: 44/44 pass. Prettier clean on changed files. ESLint reports the repository's existing quote-style errors (not new). Mocked models only; no live requests, no production data.
- Limitations/follow-up: `npm run swagger` not run: routes and auth are unchanged and response schemas for these endpoints are inferred, not declared. Not deployed. The storefront never displayed `dpPrice` or review emails, so no frontend change is needed.

### Catalogue many-to-many, step C1: schema fields, resolver and guards

- Request/problem: Storefront V3 Phase C (approved). A product or blog could belong to only one category and subcategory, and a blog could link only one product, so a softener that fits two collections or a guide that covers three products could not be modelled. Deleting a category or subcategory ignored blogs that used it, and a subcategory could be moved to another category while products still pointed at the old pairing.
- Changes/result: products gain optional `categories[]`/`subCategories[]`, and blogs gain optional `categories[]`, `subCategories[]` and `relatedProducts[]` (all `default: undefined`, so existing documents serialise unchanged). The single `category`/`subCategory`/`product` fields stay the primary; `primaryCategory`/`primarySubCategory` are aliases, not stored copies. `src/utils/productTaxonomy.js` resolves request bodies: a single field replaces only the primary and keeps the other entries; a list replaces the stored list and its first entry becomes the primary; CRM snake_case keys are still accepted. Every subcategory must belong to a selected category (rejected, never auto-added; same rule as before). Product reads of related products match any shared category. Product updates now check the taxonomy only when the request changes it, so older products with a broken mapping can still get other edits. Deleting a product removes it from blogs' `relatedProducts` and moves the blog's `product` to the next related product, or null. Category and subcategory deletes are refused while blogs use them; moving a subcategory to another category is refused while products or blogs use it. These 409s carry `counts`. Categories and subcategories gain optional collection-page content (`slug`, `h1`, `seoTitle`, `metaDescription`, `intro`, `guidance`, `faqs`, `featuredProducts`, `featuredBlogs`, `displayOrder`; `src/models/collectionContent.js`). The MCP store and taxonomy tools apply the same blog rules and counts. No data is migrated and no index is created in this step (C2 does both, behind a dry run).
- Files: `src/utils/productTaxonomy.js`, `src/models/{product,blog,category,sub-category,collectionContent}.js`, `src/controllers/{product,blog,category,sub-category}.js`, `src/services/mcp/{store,catalogTools,taxonomySeoTools,taxonomySeoSchemas}.js`, `src/docs/categories.js`, `swagger-output.json`, `test/{catalogM2m,productTaxonomy,catalogCrmContract,catalogMedia,mcpTaxonomySeo}.test.js`, `docs/PROJECT_MAP.md`.
- Validation: `node --test` on catalogM2m, productTaxonomy, catalogCrmContract, catalogMedia, mcpTaxonomySeo, publicProductPrivacy and mcpCatalogTools: 64/64 pass. Full `npm test`: 837 pass, 7 skipped, 1 fail (`test/invoiceViews.test.js`, which already fails on main). Prettier clean on changed files; ESLint shows only the repository's existing style errors and three unused-variable errors already on main. `npm run swagger` regenerated (only the 409 texts changed). Mocked models only; no live requests, no production data.
- Limitations/follow-up: not deployed. Existing data still uses only the single fields until the C2 migration runs (dry run first, `--apply` only with approval). The CRM form for several categories is on CRM branch `feat/product-multi-category` and is not merged. Coupons still match the primary category only (decision pending).

### Catalogue many-to-many, step C2: migration script (dry run by default)

- Request/problem: after C1, existing products and blogs still hold only the single `category`/`subCategory`/`product` fields, so the new lists are empty and the planned list indexes do not exist. The data also needs an audit (missing references, subcategories filed under the wrong category, duplicate titles) before anything is written.
- Changes/result: new `npm run catalog:m2m-migrate` (`src/scripts/catalog-m2m-migrate.js`, rules in `src/scripts/lib/catalogM2mPlan.js`). It is a dry run by default and prints a report: totals, missing references, parent drift (a subcategory whose parent is not the product's category), duplicate titles (categories, subcategories, products; case and spacing ignored), subcategories whose parent no longer exists, products without a category or subcategory, blogs without a category, planned writes and missing indexes. `--apply` writes a JSONL backup to `backups/` (or `CATALOG_M2M_BACKUP_DIR`) and fills `categories[]`/`subCategories[]` (and blog `relatedProducts[]`) with the primary first, then any entries already there. Missing references and parent drift are reported and not copied, and no empty lists are created. Writes go through the driver in batches of 500, so `updatedAt` and hooks are untouched. Each update applies only if the document still holds what was read. The single fields are never changed. It then creates the missing `m2m_*` indexes (products: `categories`, `subCategories`; blogs: `categories+status`, `subCategories+status`, `relatedProducts+status`). `--rollback <file>` (dry run unless `--apply`) restores each list from the backup if it still holds what was written, and drops the indexes that run created. The script switches off Mongoose's automatic index/collection creation so a dry run builds nothing. `backups/` is git-ignored.
- Files: `src/scripts/catalog-m2m-migrate.js`, `src/scripts/lib/catalogM2mPlan.js`, `test/catalogM2mPlan.test.js`, `package.json`, `.gitignore`, `docs/PROJECT_MAP.md`.
- Validation: `node --test test/catalogM2mPlan.test.js` 8/8 pass. A throwaway end-to-end run against an in-memory MongoDB (mongodb-memory-server in a temporary folder, not committed; no real database) passed all 23 checks: the dry run changed no documents or indexes and wrote no backup; `--apply` wrote the expected ObjectId lists, skipped drift and missing references, left `updatedAt` and the single fields unchanged, and created 5 indexes; a second `--apply` changed nothing; rollback restored 3 documents, skipped one edited after apply, and dropped the indexes. That run first found two bugs, both fixed: driver ObjectIds made the id helper recurse, and importing the models built schema indexes during the dry run. Full `npm test`: 845 pass, 7 skipped, 1 fail (`test/invoiceViews.test.js`, which already fails on main). Prettier clean.
- Deployment: C1 (#110) was merged and deployed through Jenkins on 2026-12-15. Live checks: `/v1/status` active; the served Swagger has the new 409 texts; `/v1/all-products?query=ecom` and `/v1/allcategories` return 200 with no `dpPrice`; a product page returns its related products; the storefront `/shop` returns 200.
- Limitations/follow-up: not run against production. Run order: deploy C1, run the dry run in the container, share the report for approval, then `--apply`. The backup lives in the container and is lost on the next deploy unless copied out with `docker cp`. The path where a document changes between the read and the write was not exercised. `src/scripts/reels-m1-migrate.js` still imports models with automatic index creation on (no effect where the indexes already exist).

### Fix: product delete failed after C1 (blog unlink update pipeline)

- Request/problem: found while testing C3 against a real (in-memory) MongoDB. Since C1 (#110) went live, every product delete (`DELETE /v1/product/delete/:id` and the CRM path) removed the product and then returned 500 "Failed to delete product", whether or not a blog linked the product. Mongoose 9 refuses the update pipeline in `unlinkProductFromBlogs` unless the `updatePipeline` option is set, and the check runs before the query is sent. As a result the product's images were not scheduled for cleanup, and blogs whose `product` was the deleted product kept pointing at it. The mocked unit tests could not see this.
- Changes/result: `unlinkProductFromBlogs` passes `{ updatePipeline: true }`. Deleting a product returns 200 again, the next related product becomes a blog's primary (or null), and image cleanup is scheduled as before.
- Files: `src/utils/productTaxonomy.js`, `test/catalogM2m.test.js`.
- Validation: throwaway in-memory MongoDB run of the real delete handler (not committed): on main's code 4 of 7 checks fail (500 after the delete, blogs not unlinked); with the fix 7/7 pass (200; next related product promoted; cleared where none is left; legacy single-field blog cleared; unrelated blog untouched). The new assertion in `test/catalogM2m.test.js` fails on main's code and passes with the fix. Full `npm test`: 845 pass, 7 skipped, 1 fail (`test/invoiceViews.test.js`, which already fails on main).
- Limitations/follow-up: products deleted in production between the C1 deploy and this fix may have left (a) blogs whose `product` points at a deleted product (public reads ignore a missing product; the C2 dry run lists them as missing references) and (b) unused Cloudinary images. Not deployed.

### Catalogue many-to-many, step C3: storefront page endpoints and relevance service

- Request/problem: Storefront V3 product, category and subcategory pages each needed several calls (product, all subcategories, every blog) and ranked guides in the browser. There was no single place applying the relevance rules (manual links, then direct product-blog links, then shared subcategory, then shared category; no drafts; no filler), and no way to set related or goes-with products by hand.
- Changes/result:
  - New read-only `GET /v1/storefront/product/:slug`. Lookup is slug, then seoSlug, then id. It returns the product (category, subCategory and the lists populated as `{_id, title, slug}`), its collections, related products (up to 8), goes-with products (staff-set only, up to 6), guides (published only, up to 6, as cards with `readingMinutes` and no article body) and a review summary.
  - New read-only `GET /v1/storefront/collection/:type/:title` (`category`|`subcategory`). Lookup is exact title, then case-insensitive title, then slug, then id. It returns the collection with its page content, the parent, its subcategories or siblings, products (featured first, then in stock) and guides (featured, then subcategory, then category, then parent category).
  - Neither endpoint returns `dpPrice`, the reviews list, `user` or drafts. Both are cached 60s (CDN 300s); 404s are `no-store`. Ranking lives in `src/services/catalogRelevance.js` (pure).
  - Products gain optional `relatedProducts[]` and `complementaryProducts[]` (`default: undefined`). Product create/update accept them (ids, comma list or JSON array; null/[] clears). The product itself is dropped; at most 24; unknown or invalid ids return 400. Deleting a product removes it from other products' lists.
  - Existing product, category and subcategory endpoints are unchanged.
- Files: `src/controllers/storefrontCatalog.js`, `src/services/catalogRelevance.js`, `src/utils/productLinks.js`, `src/routes/storefront.js`, `src/models/product.js`, `src/controllers/product.js`, `src/docs/storefront.js`, `swagger-output.json`, `test/catalogRelevance.test.js`, `test/storefrontCatalog.test.js`, `test/catalogMedia.test.js`, `docs/PROJECT_MAP.md`.
- Validation: `node --test test/catalogRelevance.test.js test/storefrontCatalog.test.js` 11/11 pass. A throwaway run against an in-memory MongoDB (real routes, models and queries; not committed) passed 31/31: ranking order, list membership, populated taxonomy, no `dpPrice`/reviews/drafts, reading minutes, cache headers, slug/id/case-insensitive/slug lookups, literal handling of regex characters, link writes (self dropped, unknown/invalid refused) and unlink on delete. It also found the product-delete bug fixed in the entry above. Full `npm test`: 856 pass, 7 skipped, 1 fail (`test/invoiceViews.test.js`, which already fails on main). `npm run swagger` regenerated; the two endpoints are documented in `src/docs/storefront.js`. Prettier clean; ESLint shows no new unused/undefined errors.
- Limitations/follow-up: not deployed. Builds on the product-delete fix (#112). The storefront does not call these endpoints yet (Phase D), and the CRM cannot edit the new links or collection content yet (Phase E). Lists stay sparse until the C2 migration runs. No AI suggestions are ranked (C4). Collection products only include items listed under the collection; a featured product outside it is ignored.

### Catalogue many-to-many, step C4: MCP lists and blog link suggestions

- Request/problem: Storefront V3 Phase C4. The MCP product and blog tools could set only one category, subcategory and product, and returned only those. Blog automation set the primary links directly, with no way to propose further products or collections for staff to approve. Also recorded here: the product-delete fix (#112) and C3 (#113) were merged and deployed through Jenkins on 2026-12-15. The new endpoints went live about 30s after the merge. Live checks on `/v1/storefront/product/kent-bathroom-water-softener` and `/v1/storefront/collection/category/Softeners` found no `dpPrice`, reviews list or drafts, the expected cache header, 5 related products and 6 guides. One guide is a CRM tagging issue: the blog "RO vs UV vs UF Water Purifiers" is tagged Softeners → Manual-Softeners. A product delete was not run on production.
- Changes/result:
  - `aquakart_create_product` takes `categories[]`, `subCategories[]` (first = primary; each subcategory must be under a listed category), `relatedProducts[]` and `complementaryProducts[]` (must exist). Product reads (`list`/`get`) return `categories[]`/`subCategories[]` as `{id, title}` (older products: the primary) and the two link lists. The `list_products` category filter already matched list membership.
  - `aquakart_create_blog` / `aquakart_update_blog` take `categories[]`, `subCategories[]` and `relatedProducts[]`. The references checked are the links the blog will have after the write (single fields and lists resolved together, as in REST). `aquakart_get_blog` returns the lists and `linkSuggestions`.
  - Blogs gain a hidden `linkSuggestions` field (`select: false`; categories, subCategories, relatedProducts, source, createdAt). Blog automation may suggest up to 4 more products and 3 more subcategories. Those are kept only if they exist in the catalogue and are not the primary, stored on the draft, and never applied or shown publicly. Staff approve one by sending it as a real link. The MCP input schema has no `linkSuggestions`, so MCP clients cannot write them. The older daily job and the CRM customer AI never ask for suggestions and are unchanged.
  - Taxonomy counts already counted list membership (from C1); now verified on a real database.
- Files: `src/services/mcp/{server,catalogTools,blogTools,store}.js`, `src/validators/mcp/blog.js`, `src/models/blog.js`, `src/jobs/aiBlogDrafts.js`, `src/content/channels/blog/{prompts,stages}.js`, `test/mcpCatalogM2m.test.js`, `test/support/mcpFakes.js`, `docs/MCP_BLOG_PUBLISHING.md`, `docs/CONTENT_AUTOMATION.md`, `docs/PROJECT_MAP.md`.
- Validation: `node --test test/mcpCatalogM2m.test.js` 7/7 pass. These tests go through the real MCP server, so strict input schemas and output schemas are enforced. All MCP and content tests: 314 pass. A throwaway in-memory MongoDB run (real store, tools, models and the public blog route; not committed) passed 10/10: list-membership counts, populated product lists, the category filter, blog lists with primary = first, suggestions stored as ObjectIds and hidden from default reads and the public `GET /v1/blog/:id`, and a single-field update replacing the primary while keeping the other entries. The first test run caught `null` ids becoming the string "null" in the list cleaner (fixed). Full `npm test`: 863 pass, 7 skipped, 1 fail (`test/invoiceViews.test.js`, which already fails on main). Prettier clean; no new ESLint unused/undefined errors. `npm run swagger` not run: no REST route or contract changed (MCP tool schemas are served by the MCP server itself).
- Limitations/follow-up: not deployed. The automation prompt change was not run against the live model, so the first automated drafts after deploy should be checked for sensible suggestions. The CRM does not show or approve suggestions yet (Phase E). There is still no MCP tool to edit products.

## 2026-12-14

### Social Automation V3 M1: Reel publishing reliability

- Request/problem: V3 audit (approved 2026-12-14): no Reel had ever reached Instagram (the only Reel waited for audio; silent Reels off; automation turned Reels into pictures), plus eleven reliability problems in rendering, validation, retries, locks, error details and Stories. The user approved M1 in both repos, silent Reels on by default, Docker-only real-FFmpeg tests, recovery of existing stuck posts without new paid images or bypassing approval.
- Changes/result: encoding profiles standard / compatibility / fallback (capped bitrate, closed 2 s GOP, AAC-LC 128 kb/s, BT.709, no edit lists; `RENDERER_VERSION` 2); full FFprobe + keyframe + MP4 box validation stored on `reel.render.validation`; video-only or silent-AAC silent Reels; audio modes automatic (silent fallback, `audioNote`) / manual / none; automation never converts a Reel to a picture; silent Reels default on (`SILENT_REELS_OFF` when switched off); render backoff and `RENDER_INTERRUPTED` recovery; Reels skip the feed shape rule; scheduler blockers use the real silent setting; post and asset lease owners with heartbeats, owner-only outcome and `PUBLISHING` marker writes, operation lock renewal; fresh attempts after confirmed non-retryable failures (`publishing.instagram.attempt` in the idempotency keys), never after uncertain ones; `CONTAINER_FAILED` retried only for expired/fetch problems; READY containers re-checked and re-made after 23 h; sanitized Meta error details (Graph code/subcode/type/trace id, HTTP status, user message, container status text and code, step); `publishState` and `step`/`outcome` on post views; stale direct publishes reconciled by the publish job (never re-posted); `campaign.reelMediaId` from `externalId`; `share_to_feed` follows `reels.shareToFeed`; Stories verified only with read-back evidence (`STORY_UNVERIFIED` → `uncertain`); Reel wording in errors and notifications. New `npm run reels:m1-migrate` (dry run / `--apply`), `reels:docker-test` (`Dockerfile.reels-test`), `reels:probe-report`.
- Files: `src/social/reels/{settings,ffmpeg,renderer,reels}.js`, `src/social/{index,views,publishSchedule,storyPublisher}.js`, `src/services/mcp/{instagramTools,instagramGraph,socialTools,socialSchemas,store,metaErrors}.js`, `src/models/socialPost.js`, `src/models/mcp/instagramAsset.js`, `src/content/settings.js`, `src/controllers/crm/socialPosts.js`, `src/scripts/{reels-m1-migrate,reels-probe-report}.js`, `src/scripts/lib/reelTestMedia.js`, `Dockerfile.reels-test`, `package.json`, `swagger-output.json`, `test/socialReelsM1.test.js` (new, 25), `test/media/reelsFfmpeg.media.test.js` (new, 7, Docker), `test/{socialReels,socialV2,mcpInstagram}.test.js`, `test/support/mcpFakes.js`, `docs/{SOCIAL_V3,SOCIAL_REELS,SOCIAL_V2}.md`.
- Validation: `npm test` 796 tests: 788 pass, 7 skipped (real-FFmpeg media tests; no FFmpeg on this PC), 1 failure = the existing `test/invoiceViews.test.js` case, untouched. `npm run swagger` regenerated. Docker media tests and the before/after FFprobe report not run yet (Docker isn't installed here). No production writes, no Meta calls, no paid generation.
- Limitations/follow-up: needs the migration run during the approved deploy; Meta acceptance of the profiles is confirmed only by the M5 live tests; corrective re-renders, delivery checks and the watchdog are M2.

## 2026-12-11

### Delete rejected social posts

- Request/problem: the user wants rejecting to ask for a reason and rejected posts to be deletable.
- Changes/result: rejecting already required a reason (`VALIDATION_FAILED` without one). New `socialTools.deleteSocialPost` and `DELETE /v1/crm/social-posts/:id` (`social.review`): only `rejected` posts, revision-checked, conditional delete (`store.deleteSocialPost`), audit `crm.social.delete` with the title and rejection reason; an already deleted post returns `alreadyDeleted: true`. Other statuses get `SOCIAL_POST_NOT_DELETABLE` (409). Not an MCP tool. Generated files are left to the weekly media cleanup (files of a deleted post are orphans).
- Files: `src/services/mcp/{socialTools,store}.js`, `src/controllers/crm/socialPosts.js`, `src/routes/crm/socialPosts.js`, `swagger-output.json`, `test/mcpSocialDrafts.test.js` (+1), `test/support/mcpFakes.js`, `docs/SOCIAL_V2.md`.
- Validation: `npm test` 764 tests, 763 pass; the one failure is the existing `test/invoiceViews.test.js` case, untouched. `npm run swagger` regenerated. No production writes.
- Limitations/follow-up: Cloudinary files are removed only by the weekly cleanup, and only when its dry run is switched off. An Image Studio card whose post was deleted shows that the post is gone.

### Instagram artwork made in feed size (4:5) plus Reel size (9:16)

- Request/problem: approval failed with "aspect ratio between 4:5 and 1.91:1"; the user asked why image generation isn't aligned to Instagram. In Reel mode the brand step produced only 9:16 artwork, which Instagram (and our check) refuse as a feed picture.
- Changes/result: `brandOutput` renders portrait photos twice from the same photo: a 4:5 feed picture (new `PHOTO_FRAMES.feed`, 1080×1350) as the post's picture and 9:16 Reel artwork as `brand.reel`. The validate step checks both. The draft step stores both and passes `reelArtworkMediaId` (context only) so the post keeps `reelArtwork` for the Reel and Story. Cleanup includes `aquakart/content/feed/`. No extra paid image.
- Files: `src/content/lib/banner.js`, `src/content/channels/instagram/stages.js`, `src/content/channels/blog/deps.js`, `src/services/mcp/socialTools.js`, `src/social/cleanup.js`, `test/contentInstagramPhotos.test.js` (+1), `test/mcpSocialDrafts.test.js` (+1), `test/socialV2.test.js`, `docs/SOCIAL_V2.md`.
- Validation: `npm test` 763 tests, 762 pass; the one failure is the existing `test/invoiceViews.test.js` case, untouched. No production writes.
- Limitations/follow-up: applies to pictures branded after deploy. Jobs already branded at 9:16 keep the earlier path (draft accepted as Reel artwork, then a Reel or the 4:5 "Post as a picture" version).

### Post as a picture when there is no audio (no video needed)

- Request/problem: the user wants posts that are ready but have no audio to be publishable without generating a video. Automatic posts waited as "waiting for audio" Reels, and their 9:16 artwork can't be an Instagram feed picture.
- Changes/result: `prepareAutomatedReel` posts a picture when no audio is available (silent Reels off); new `reels.usePicture` / `POST /v1/crm/social-posts/:id/picture` drops Reel settings and video and, for 9:16 Reel artwork, swaps in a 4:5 feed version (`feedPicture.js`, sharp, stored via `blogTools.storeImage`) while keeping `reelArtwork`; `saveReel` restores the original; picture Stories use the original; views add `needsFeedPicture`/`reelArtwork` and a clearer approval message; cleanup and `socialPostsUsingMedia` include `reelArtwork`. Test fake store now removes `$unset` fields like MongoDB.
- Files: `src/social/feedPicture.js` (new), `src/social/{index,cleanup,storyPublisher}.js`, `src/social/reels/reels.js`, `src/models/socialPost.js`, `src/services/mcp/{socialTools,socialSchemas,store}.js`, `src/controllers/crm/socialReels.js`, `src/routes/crm/socialPosts.js`, `swagger-output.json`, `test/socialReels.test.js` (+3), `test/support/mcpFakes.js`, `docs/SOCIAL_V2.md`.
- Validation: `npm test` 761 tests, 760 pass; the one failure is the existing `test/invoiceViews.test.js` case, untouched. `npm run swagger` regenerated. No production writes, nothing published.
- Limitations/follow-up: posts already stuck (waiting for audio, or picture posts with 9:16 artwork) need "Post as a picture" in the CRM once. `prepareAutomatedReel` itself has no unit test (it uses the live store); its parts do.

### Image Studio / automatic Instagram drafts failed with "aspect ratio between 4:5 and 1.91:1"

- Request/problem: Image Studio jobs failed at the draft step ("Instagram posters must be at least 320px wide with an aspect ratio between 4:5 and 1.91:1"), so they never reached review. Since V2, Reel mode makes 9:16 (1080×1920) artwork, but the social draft check still allowed only feed shapes. Every automatic post in Reel mode was affected.
- Changes/result: `posterProblems` accepts 9:16 Reel artwork (width ≥ 540) when the automation facade passes `reelArtwork` in the context (never from MCP arguments) or when the post is a Reel; picture posts with Reel artwork stay blocked from publishing as pictures; caption edits keep the accepted poster. Reel-artwork drafts use a new idempotency key (`…:reel-social:…`) because the earlier non-retryable failure would otherwise replay on Retry.
- Files: `src/services/mcp/socialTools.js`, `src/content/channels/blog/deps.js`, `src/content/channels/instagram/stages.js`, `test/mcpSocialDrafts.test.js` (+1), `test/contentInstagram.test.js`, `test/contentImageStudio.test.js`, `docs/SOCIAL_V2.md`.
- Validation: `npm test` 758 tests, 757 pass; the one failure is the existing `test/invoiceViews.test.js` case, untouched. No production writes, nothing published.
- Limitations/follow-up: failed jobs need Retry in the CRM after deploy (the paid picture is reused). The draft is then turned into a Reel by `prepareReel`; if that step fails, staff make the Reel in the review drawer.

## 2026-12-10

### Blog write step no longer fails on a slightly long banner subline

- Request/problem: a blog job failed at "write" with `Failed to parse structured output … too_big … maximum 90 … subline`. Structured outputs fix the JSON shape but not zod lengths, so one short field a few characters over the limit threw away the whole article, and retries overshot again.
- Changes/result: `createClaudeJson` now parses with `repairingParser`: on validation failure, if every issue is a too-long short text (limit <= 300, cut at a word boundary) or a too-long list (extra items dropped), the reply is repaired and validated again; otherwise it fails as before (`INVALID_OUTPUT`, retried). The result lists `repaired` paths and the blog write step notes them. Error text is shorter and names the fields. Applies to every content step using `createClaudeJson`.
- Files: `src/content/providers/structuredRepair.js` (new), `src/content/providers/claude.js`, `src/content/channels/blog/stages.js`, `test/contentStructuredRepair.test.js` (new, 5), `docs/CONTENT_AUTOMATION.md`.
- Validation: `npm test` 757 tests, 756 pass; the one failure is the existing `test/invoiceViews.test.js` case, untouched. No production writes.
- Limitations/follow-up: the failed job needs Retry in the CRM after deploy. Article HTML, slugs and too-short fields are never repaired.

### Blog topic mix (70 % softeners/sand/iron filters, 30 % RO) and Story tick for all posts

- Request/problem: the user wants daily blogs focused 70 % on water softeners, sand filters and iron filters and 30 % on RO (3 blogs a day: 2 and 1), and a tick so a post also goes to the Story when it is published.
- Changes/result:
  - new `settings.topicMix` (default on, 70/30) and `blog/topicMix.js`: each slot gets a focus (morning and evening softeners/filters, afternoon RO), spare posts take the focus furthest below its share over 30 days;
  - the plan stage reserves topics of the focus (saved `focus`, or whole-word keyword match for older topics), asks Claude for topics within the focus when none are free, and falls back to any topic with a note;
  - `content_topics.focus`, `outputs.plan.focus`, board `job.focus` and `topicMix`;
  - `social_posts.storyOnPublish` and `PUT /v1/crm/social-posts/:id/story-option`; picture posts now post their image as a Story (IMAGE reconcile, `STORY_IMAGE_MISSING`); the direct CRM publish queues the Story after success; cleanup waits for any post's Story.
- Files: `src/content/channels/blog/{topicMix,repo,prompts,stages}.js`, `src/content/{settings,board}.js`, `src/models/content/contentTopic.js`, `src/models/socialPost.js`, `src/social/{index,storyPublisher,cleanup,views}.js`, `src/services/mcp/{socialTools,socialSchemas,instagramGraph}.js`, `src/controllers/crm/{socialPosts,socialReels}.js`, `src/routes/crm/socialPosts.js`, `swagger-output.json`, `test/contentTopicMix.test.js` (new, 7), `test/support/contentBlogFakes.js`, `test/socialV2.test.js` (+3), `test/mcpSocialDrafts.test.js` (+1), `docs/CONTENT_AUTOMATION.md`, `docs/SOCIAL_V2.md`.
- Validation: `npm test` 752 tests, 751 pass; the one failure is `test/invoiceViews.test.js` ("builds separate admin and customer invoice destinations from one id"), untouched by this work. `npm run swagger` regenerated. No production writes, nothing published.
- Limitations/follow-up: applies to slots planned after deploy. Older pool topics without a focus are matched by keywords only. `social.reels.publishStory` now also covers picture posts (on by default): picture posts published after deploy go to the Story unless the tick or the setting is off.

### Social Media Automation V2 (Aureon audio library, Stories, SEO, cleanup)

- Request/problem: the user's "Social Media Automation V2" and "Audio Source Management" specs. Audio Library playback was broken in the CRM: the player waited for WaveSurfer, so no waveform meant no playback (fixed in the CRM).
- Changes/result:
  - permanent Aureon audio store (mounted volume only, atomic, SHA-256 checked);
  - signed Range streaming at `/v1/social/audio/:id/stream`;
  - provider order with fallback, import from trusted links, recommendations, dry-run migrate and release of Cloudinary copies;
  - non-blocking `waiting_audio` Reels, and `AUDIO_REQUIRED` blocks publishing unless silent publishing is allowed;
  - 1080×1920 automation artwork with the official logo composited;
  - 10 s still Reels by default, with a non-silent audio check;
  - Story after the Reel, with idempotent retries and reconciliation;
  - Social SEO module (authorised Meta APIs, a cache, labelled fallback);
  - Cloudinary cleanup, plus the weekly `social-media-cleanup` job (dry run by default);
  - `settings.social`.
  - See `docs/SOCIAL_V2.md`.
- Files: `src/social/**`, `src/models/{socialAudio,socialPost,socialSeoCache}.js`, `src/routes/socialAudioStream.js`, `src/routes/crm/socialPosts.js`, `src/controllers/crm/socialReels.js`, `src/services/mcp/{instagramGraph,socialTools,socialSchemas,store}.js`, `src/services/scheduler/{index,actions}.js`, `src/content/{settings.js,lib/banner.js,channels/instagram/stages.js,channels/blog/deps.js}`, `app.js`, `Jenkinsfile`, `src/scripts/reels-selftest.js`, `test/socialV2.test.js`, `test/socialReels.test.js`, `docs/SOCIAL_V2.md`, `docs/SOCIAL_REELS.md`.
- Validation: `npm test` gave 741 tests, 740 passing. The one failure is the existing `test/invoiceViews.test.js` ("builds separate admin and customer invoice destinations"), which this branch doesn't touch. `test/socialV2.test.js` passes all 20 tests. Not run: the FFmpeg self-test in the container, any live Meta call, any Aureon write. Nothing was published.
- Limitations/follow-up: create the Aureon host folder before deploying. Meta App Review is needed for Hashtag Search and `pages_read_engagement` for Business Discovery. Keep cleanup in dry run until the first report has been reviewed.

### Instagram Reels, Audio Library and scheduled publishing

- **Problem:** the user wants Instagram Reels made from a social post's picture plus licensed audio, played with sound in the CRM drawer before approval, then published now or at a set time. Before this change:
  - posts were picture-only;
  - `scheduledFor` was informational;
  - there was no FFmpeg on the server.
- **Behaviour:**
  - **Audio Library.** Audio is uploaded from the browser straight to Cloudinary with a server signature, then registered after FFprobe checks it (MP3/WAV/AAC/M4A, ≤25 MB, licence confirmed).
  - **Reel settings.** Settings are duration, effect, background, fade, and an audio trim with volume, loop and fades.
    - Saving queues a render on the new `social-reel-render` job, which runs every minute, one at a time, with leases and retries.
    - The render is sharp still + FFmpeg (spawn, no shell) → 1080×1920 30 fps H.264 / AAC 48 kHz fast-start MP4, validated with FFprobe and stored in Cloudinary `aquakart/social-reels/`.
    - Changing any setting drops the video, the approval and any schedule. Approval needs a ready video.
  - **Instagram publisher.** The publisher gained a REELS branch: `media_type=REELS`, `video_url`, `share_to_feed=true`, longer processing poll, no temp cleanup. The IMAGE branch is unchanged.
  - **Publish now / Schedule.** New `publishSchedule`: Publish now, Schedule, Reschedule and Cancel (`POST`/`DELETE /:id/schedule`, `social.review` + `instagram.publish`).
    - The new `social-scheduled-publish` job publishes only approved posts a person explicitly scheduled.
    - It holds a lease, recovers after a restart, retries temporary and unclear failures up to 6 times, and sends a CRM notification plus Discord on success or failure.
    - Old `scheduledFor` values are never published.
    - Editing or rejecting a post cancels its schedule; edits are refused while publishing.
  - **Docker image.** The image installs `ffmpeg` (with ffprobe). `npm run reels:selftest` renders a test Reel locally without uploading or posting.
- **Files:**
  - Dockerfile, package.json
  - `src/social/{index,views,publishSchedule}.js`
  - `src/social/reels/{settings,ffmpeg,renderer,storage,audioLibrary,reels}.js`
  - `src/models/socialAudio.js`, `src/models/socialPost.js` (`format`, `reel`, `publishSchedule`, indexes), `src/models/mcp/instagramAsset.js` (`mediaType`, source `reel`)
  - `src/services/mcp/{socialTools,instagramTools,instagramGraph,socialSchemas,store}.js`
  - `src/services/scheduler/{actions,index}.js`
  - `src/controllers/crm/{socialPosts,socialReels}.js`, `src/routes/crm/socialPosts.js`
  - `src/scripts/reels-selftest.js`
  - `test/socialReels.test.js` (new, 19), `test/support/mcpFakes.js` (`$unset`, claim methods, container media type)
  - `docs/SOCIAL_REELS.md` (new), `docs/SOCIAL_DRAFTS.md`, `docs/PROJECT_MAP.md`, `swagger-output.json`
- **Validation:**
  - `node --test test/socialReels.test.js`: 19/19.
  - Social, Instagram and content tests: 65/65.
  - Full `npm test`: see the PR. The pre-existing invoice destination failure also fails on main.
  - A real FFprobe (static Windows build) read a generated WAV correctly through `runProcess` and `checkAudioProbe`.
  - `npm run swagger` lists the new routes.
- **Limitations:**
  - FFmpeg itself has not been run on this machine (no ffmpeg or Docker locally), so the first real render happens on the server. Run `npm run reels:selftest` in the container after the deploy.
  - No live Instagram Reel has been published.
  - Meta processing time for long videos can exceed the 2-minute poll; the job retries.

## 2026-12-09

### Image studio: Generate (Claude concept -> GPT Image -> logo -> draft), queue and requeue

- Request/problem: staff want to press Generate, have Claude write a concept,
  have GPT Image make the picture from that same concept with the Aquakart
  logo on top, and manage a queue with requeue.
- Changes/result: new `instagram_studio` channel (job kind `studio`): plan ->
  Claude concept -> OpenAI photo of the same scene (one paid request per job,
  ledger-reused on retry, OpenAI only) -> white logo + headline -> Instagram
  draft for approval. `src/content/studio.js`: `GET/POST /studio`
  (requestId idempotency; refuses before queueing when automation is off,
  OpenAI isn't ready, the budget/daily limit is used up or 5 jobs wait) and
  `POST /studio/:key/requeue` (same concept / new concept). Studio jobs can
  be cancelled while waiting (`canSkip`). Discord alerts name them as
  Instagram posts. Nothing publishes.
- Files: `src/content/studio.js` (new), `src/content/channels/instagram/stages.js`,
  `src/content/channels/instagram/prompts.js`, `src/content/channels/index.js`,
  `src/content/statuses.js`, `src/models/content/contentJob.js`,
  `src/content/jobActions.js`, `src/content/alerts.js`,
  `src/controllers/crm/contentAutomation.js`, `src/routes/crm/contentAutomation.js`,
  `test/contentImageStudio.test.js` (new, 10), `docs/IMAGE_GENERATION.md`.
- Validation: `node --test test/contentImageStudio.test.js` 10/10; `npm test`
  701/702 (the failing invoice-destinations test also fails on main). No live
  OpenAI or Claude request was made.
- Limitations/follow-up: square only; the concept can't be edited before the
  picture (requeue with a new concept instead).

### Image generation moves from Gemini to OpenAI GPT Image 2.6 (off until tested)

- Request/problem: switch paid image generation to OpenAI
  `gpt-image-2.6-flare` (premium `gpt-image-2.6-sunburst`, off), keep Claude
  for all text and Gemini text features unchanged, protect the $50 prepaid
  credit, never auto-publish.
- Changes/result: new image service (`src/content/images/`) with a usage
  ledger (`content_image_generations`), an atomic budget
  (`content_image_budget`: $48 cap, $5 warning, 10 requests/day), one paid
  request per idempotency key (stage retries reuse the stored picture), no
  automatic paid retries, no fallback model, no premium escalation;
  uncertain outcomes (timeouts after sending) are charged at the estimate
  and block a repeat until resolved in the CRM. OpenAI client
  (`src/content/providers/openai.js`) for generations and edits with
  billed/not-billed error classes (`AUTH`, `ORG_VERIFICATION_REQUIRED`,
  `MODEL_ACCESS`, `MODEL_NOT_FOUND`, `QUOTA_EXCEEDED`, `RATE_LIMITED`,
  `MODERATION_BLOCKED`, `UNCERTAIN`). Key `CONTENT_OPENAI_API_KEY` in
  aqua-env (CRM Providers & keys), provider Test reads the model record
  (free). Settings `imageGeneration` (OpenAI off by default, Gemini images
  off); `instagram.imageSource` `photo` (old `gemini_photo` still read).
  Blog banners: GPT Image editorial artwork first when on, else/after a
  failure the free Claude SVG. Instagram squares and festival greetings:
  OpenAI photo when on; otherwise the blog illustration / "pending
  configuration". CRM endpoints `GET /images`, `GET /images/estimate`,
  `POST /images/:key/resolve`, `POST /images/budget/reconcile`. Exact
  Instagram/banner formats (`formats.js`). `npm run images:smoke` (dry run;
  `--confirm` = exactly one image + real logo + one Instagram draft, never
  published).
- Files: `src/content/images/{pricing,formats,store,service,index}.js`,
  `src/content/providers/{openai,index}.js`, `src/content/lib/{timeout,photo}.js`,
  `src/content/settings.js`, `src/content/channels/blog/{stages,prompts,deps}.js`,
  `src/content/channels/instagram/stages.js`, `src/content/dispatcher.js`,
  `src/models/content/{imageGeneration,imageBudget}.js`,
  `src/controllers/crm/contentAutomation.js`, `src/routes/crm/contentAutomation.js`,
  `src/scripts/openai-image-smoke.js`, `package.json`,
  `test/contentOpenAIImages.test.js` (new, 23), `docs/IMAGE_GENERATION.md`
  (new), `docs/CONTENT_AUTOMATION.md`, `.env.example` (comment only).
- Validation: `npm test` 691/692; the one failure (invoice destinations) also
  fails on main. All OpenAI calls in tests are fakes; no live OpenAI request
  has been made. The Mongo reservation is checked by query shape, not
  against a live database.
- Limitations/follow-up: MCP tools for paid generation, CRM image studio,
  product compositing, portrait/story creatives in the pipeline, and a
  Spasta/Aureon worker client are not built (worker not in this workspace).

## 2026-12-08

### Instagram: Gemini photo squares, festival greetings, duplicate checks

- Problem: Instagram squares reused the blog's flat illustration; the user
  wants photo-realistic pictures like ChatGPT / Gemini (Nano Banana), Claude
  choosing the scene, a greeting post for festivals, and no duplicates.
- Behaviour: `settings.instagram.imageSource` (`gemini_photo` default,
  `blog_illustration`) and `photoModel` (default `gemini-2.5-flash-image`).
  With photos, Claude writes the scene (different from the last 20) and
  Gemini makes the picture; near-duplicate pictures (difference hash, last
  180 days) are regenerated with a new angle up to 3 times; Gemini failing
  on the last attempt falls back to the blog illustration with a warning.
  New full-bleed photo layout with the white logo file. New
  `settings.festivals` (calendar seeded Christmas 2026 → Diwali 2027) and
  channel `instagram_festival`: one greeting DRAFT per festival and date,
  made `leadDays` before, planned for `postAt` on the day. Post origin gets
  `festival`; the board also lists running social jobs. The Gemini Test
  checks the photo model too. Nothing is published automatically.
- Files: src/content/settings.js, src/content/lib/photo.js (new),
  src/content/lib/banner.js (`renderPhotoSquare`,
  `computePhotoSquareLayout`), src/content/channels/instagram/{stages,prompts}.js,
  src/content/channels/index.js, src/content/channels/blog/deps.js
  (`recentImages`), src/content/dispatcher.js (`syncFestivals`),
  src/content/statuses.js, src/content/board.js, src/content/socialOrigin.js,
  src/content/providers/gemini.js, src/models/content/contentJob.js
  (`festival`), src/models/socialPost.js, src/services/mcp/{socialTools,socialSchemas}.js,
  test/contentInstagramPhotos.test.js (new, 11), test/contentInstagram.test.js,
  test/mcpSocialDrafts.test.js, docs/CONTENT_AUTOMATION.md
- Validation: `node --test test/mcp*.test.js test/content*.test.js
test/social*.test.js` → 275/275 pass (Gemini, Claude and Cloudinary
  faked). No real Gemini image was generated; not deployed.
- Limitations: Nano Banana needs a Gemini key with image generation
  (billing) enabled. Festival dates after Diwali 2027 must be added in the
  CRM. The scene check is textual (trigrams), not semantic.

## 2026-12-07

### Social posts: show where each post's image came from

- Problem: the CRM Social Posts cards didn't say whether a post was made by
  Blog Automation (and which provider drew the image) or uploaded through the
  connector (e.g. from ChatGPT).
- Behaviour: every social post view (CRM routes and MCP tools) now has
  `origin { kind, client, imageProvider, imageModel, captionModel,
contentJob, blogId }`. Blog Automation's square stage passes the provider
  (`svg` = Claude, `cloudflare`, `gemini`), models, slot job and blog id
  through the social facade's context (MCP clients can't set it; the MCP
  input schema is strict). New `AquaSocialPost.origin` field. For squares
  made earlier, the CRM list/get fill the details from the content job
  outputs (read-only, `src/content/socialOrigin.js`); a failed lookup never
  fails the request.
- Files: src/models/socialPost.js, src/services/mcp/socialTools.js
  (`originView`, `AUTOMATION_CLIENT_ID`), src/services/mcp/socialSchemas.js,
  src/content/channels/blog/deps.js, src/content/channels/instagram/stages.js,
  src/content/socialOrigin.js (new), src/controllers/crm/socialPosts.js,
  src/routes/crm/socialPosts.js, test/mcpSocialDrafts.test.js,
  test/contentInstagram.test.js, docs/SOCIAL_DRAFTS.md
- Validation: `node --test test/mcp*.test.js test/content*.test.js
test/social*.test.js` → 264/264 pass. Not deployed or live-checked.
- Limitation: nothing is written back to older posts; the lookup runs on
  each CRM read of an automated post without stored details.

### Meta OAuth: show Meta's reason when a token can't be checked

- Problem: Test connection reported only "token_invalid: Meta could not
  check it." when debug_token itself failed, hiding why.
- Behaviour: the message now carries Meta's error text (redacted for
  anything token-like) and code, e.g. "Cannot parse access token (code 190)"
  for an Instagram-Login token. Nothing else changed.
- Files: `src/social/meta/oauth.js`, `test/socialMetaOAuth.test.js`.
- Validation: `node --test test/socialMetaOAuth.test.js
test/socialMetaWebhook.test.js` 22/22 (new assertion in the Test
  connection test).
- Limitations/follow-up: None.

### Meta OAuth: Connect Instagram from the CRM

- Problem: the Instagram token had to be pasted by hand; the user wants
  Connect / Reconnect / Test connection in the CRM through Meta's Login for
  Business (configured system-user token flow) without breaking the webhook.
- Behaviour: `GET /v1/social/meta/authorize` (settings.manage) returns the
  Meta URL with a hashed, single-use, 10-minute state stored in
  `meta_oauth_states`; `GET /v1/social/meta/callback` (public, before the
  request logger) consumes the state (invalid / expired / replayed refused),
  handles denial, exchanges the code, checks the token with debug_token
  (valid, this app, not expiring within a day, instagram_basic +
  instagram_content_publish) and that it reads INSTAGRAM_USER_ID with the
  same username, and only then replaces INSTAGRAM_ACCESS_TOKEN in aqua-env
  (encrypted). Redirects to the CRM with `meta=connected|error&reason=`.
  `GET /status` (settings.read) and `POST /test` (settings.manage) report
  and re-check the connection (`social_connections`, no tokens). Real
  expiry from debug_token; no 60-day assumption.
- Files: `src/social/meta/oauth.js`, `src/routes/socialMetaOAuth.js`,
  `src/models/social/metaOAuthState.js`, `src/models/social/socialConnection.js`,
  `src/docs/socialMetaOAuth.js` (new); `app.js` (mounts),
  `swagger-autogen.js`, `src/docs/routeGroups.js`, `swagger-output.json`,
  `docs/SOCIAL_META_OAUTH.md` (new), `docs/PROJECT_MAP.md`,
  `test/socialMetaOAuth.test.js` (new, 9).
- Validation: `node --test test/socialMetaOAuth.test.js` 9/9 (fake Meta,
  in-memory models; includes the webhook still verifying and refusing
  unsigned posts); `npm test` 656/657 (the invoiceViews failure is also on
  main).
- Limitations/follow-up: publishing picks up a new token after a restart
  (`status.restartRequired`). Meta dashboard must list the redirect URI.

### Content automation: Instagram square drafts after each blog slot

- Problem: the user wants the same banner as a 1000x1000 Instagram post at
  the blog times, with a Claude caption, approved in the CRM before posting.
- Behaviour: when a slot (or its spare) is drafted the dispatcher queues an
  `instagram_square` job (`<date>:ig-<slot>`) if
  `settings.instagram.squareDrafts` is on (default on). It reuses the
  slot's illustration and banner text, Claude writes the caption and alt
  text (checked against Instagram's caption rules), `renderSquareBanner`
  makes a 1000x1000 JPEG with the real logo, and the last step creates an
  Instagram post DRAFT through the existing social tools (create/read-only
  facade). Staff approve and publish in CRM → Social Posts. The guard test
  now also forbids publishSocialPost / reviewSocialPost / publishInstagram /
  media_publish anywhere in `src/content`.
- Files: `src/content/channels/instagram/{prompts,stages}.js` (new),
  `src/content/lib/banner.js` (`SQUARE`, `computeSquareLayout`,
  `renderSquareBanner`; the 1920x1080 renderer unchanged),
  `src/content/channels/index.js`, `src/content/channels/blog/deps.js`
  (`createSocialDraftFacade`, `sourceJobs`), `src/content/dispatcher.js`
  (`queueInstagram`), `src/content/statuses.js`, `src/content/settings.js`
  (`instagram.squareDrafts`), `src/models/content/contentJob.js`
  (`sourceJob`), `src/content/board.js` (`social.jobs`, `socialPostId`),
  `src/content/alerts.js`, `swagger-output.json`,
  `test/contentInstagram.test.js` (new, 10), `test/contentQueue.test.js`
  (guard), `docs/CONTENT_AUTOMATION.md`.
- Validation: `node --test test/contentInstagram.test.js` 10/10 (a real
  square render checked as 1000x1000 JPEG); `npm test` 634/635
  (invoiceViews failure also on main). Not deployed; no Instagram post made.

### Content automation: Claude banners for published blogs too (staff opt-in)

- Problem: 6 published blogs (written by staff) have no title image; banners
  were limited to drafts.
- Behaviour: `GET /banners/candidates?status=published` lists published blogs
  without an image (including old ones with no status). `POST /banners`
  queues them only with `allowPublished: true` (otherwise `is_published`),
  marking the job `liveBlog`. Banner steps refuse a live blog unless the job
  has that flag; the attach for a live blog uses a new facade with
  `blogs:publish` that exposes only upload, attach and read; the read-back
  requires the status unchanged. Article, title and status never change.
- Files: `src/content/banners.js`, `src/content/channels/blog/bannerStages.js`,
  `src/content/channels/blog/deps.js` (`createLiveImageFacade`),
  `src/content/channels/blog/repo.js` (`listImagelessBlogs`),
  `src/models/content/contentJob.js` (`liveBlog`),
  `src/controllers/crm/contentAutomation.js`, `src/docs/contentAutomation.js`,
  `swagger-output.json`, `test/contentBanners.test.js` (+4),
  `docs/CONTENT_AUTOMATION.md`.
- Validation: `node --test test/contentBanners.test.js` 11/11 (a live blog
  through the real blog tools stays published with the article unchanged;
  refused without the flag); `npm test` 624/625 (invoiceViews failure also
  on main); the "no content automation code can publish" guard passes
  unchanged. Not deployed.

### Meta Instagram webhook: /v1/social/meta/webhook

- Problem: Aquakart's Meta app needs a webhook callback for the Instagram
  account (comments, messages, mentions and other subscribed fields), built
  so Facebook and Threads can follow.
- Behaviour: `GET /v1/social/meta/webhook` echoes `hub.challenge` when
  `hub.mode=subscribe` and the token matches `META_WEBHOOK_VERIFY_TOKEN`
  (constant-time; 403 otherwise or while unset). `POST` checks
  `X-Hub-Signature-256` over the raw body with `META_APP_SECRET` (401 bad
  or missing; 503 while the secret is unset), splits the body into events
  with stable keys, stores each once in `meta_webhook_events` (unique key,
  30-day TTL; redeliveries acknowledged and skipped), answers
  `200 EVENT_RECEIVED` (500 if storing fails so Meta retries) and processes
  after the reply through a `<platform>:<kind>` handler registry. No
  handlers are registered: events are stored and marked ignored. Logs are
  JSON lines with counts/kinds/keys only. Mounted before morgan and all
  auth so Meta can call it and the verify token stays out of access logs.
  Settings live in aqua-env (CRM → Settings → Environment); none committed.
- Files: `src/routes/socialMetaWebhook.js` (new),
  `src/social/meta/{config,signature,events,processor}.js` (new),
  `src/models/social/metaWebhookEvent.js` (new),
  `src/docs/socialMetaWebhook.js` (new), `app.js` (raw body for the path,
  mount), `swagger-autogen.js`, `src/docs/routeGroups.js`,
  `swagger-output.json` (one new path), `.env.example` (names only),
  `test/socialMetaWebhook.test.js` (new, 13),
  `docs/SOCIAL_META_WEBHOOK.md` (new), `docs/PROJECT_MAP.md`.
- Validation: `node --test test/socialMetaWebhook.test.js` 13/13 (real HTTP
  server, in-memory event store); `npm test` 633/634 (invoiceViews failure
  also on main); `npm run swagger` adds only the webhook path. Not deployed
  or run against Meta yet.
- Follow-up: set the Meta settings in aqua-env, deploy, verify the callback
  in the Meta dashboard. `/v1/social/meta/callback` (OAuth) is not built.

## 2026-12-06

### Content automation: banner requests said not_found; Retry/Run now locked the blog job

- Problem: (1) `loadBlogForBanner` checked ids with a pattern that had lost
  its backslash (`[a-fd]{24}`), so every real blog id was rejected and
  `POST /banners` skipped all drafts as not_found. (2) Retry / Run now /
  Check now / banners passed the staff name or email as the scheduler's
  `triggeredBy` (an ObjectId field): `runJobNow` locked the blog job, then
  creating the run record failed, so the job stayed "running" until its
  26-minute lock ran out and retried slots waited.
- Behaviour: ids are checked with `[a-f0-9]{24}`; the controller passes
  `req.user._id` and `triggeredByOf` drops anything that is not a 24-hex id.
- Files: `src/content/channels/blog/repo.js`, `src/content/jobActions.js`,
  `src/content/banners.js`, `src/controllers/crm/contentAutomation.js`,
  `test/contentBanners.test.js` (+1, real repo),
  `test/contentJobActions.test.js` (+1).
- Validation: the repo test fails with the old pattern and passes with the
  fix; `npm test` 620/621 (invoiceViews failure also on main).
- Ops (live, user asked): scheduled job `blog-ai-drafts` (Gemini, image-less
  drafts) paused with `PATCH /v1/crm/jobs/:id { enabled: false }`.

### Content automation: Claude banners for existing image-less drafts

- Problem: the older Gemini "AI blog drafts" job saves drafts without
  images; staff want the content automation to add Claude banners to them.
- Behaviour: new channel `blog_banner` / job kind `banner` reusing the
  image and brand steps; Claude writes only the banner text; the draft step
  attaches the banner to the existing draft and reads it back. Never
  rewrites, deletes or publishes; only drafts without a title image.
  `GET /v1/crm/content-automation/banners/candidates` and
  `POST /v1/crm/content-automation/banners`. The board shows banner jobs
  separately; spare-post fill and the watchdog's at-risk check apply to slot
  jobs only; alerts name banner jobs.
- Files: `src/content/channels/blog/bannerStages.js` (new),
  `src/content/banners.js` (new), `src/content/channels/index.js`,
  `src/content/channels/blog/prompts.js`, `src/content/channels/blog/repo.js`,
  `src/content/channels/blog/stages.js` (export toStageError),
  `src/content/statuses.js`, `src/content/board.js`,
  `src/content/dispatcher.js`, `src/content/watchdog.js`,
  `src/content/alerts.js`, `src/content/jobActions.js`,
  `src/controllers/crm/contentAutomation.js`,
  `src/routes/crm/contentAutomation.js`, `src/docs/contentAutomation.js`,
  `swagger-output.json`, `test/contentBanners.test.js` (new, 6),
  `docs/CONTENT_AUTOMATION.md`.
- Validation: `node --test test/contentBanners.test.js` 6/6 (real blog tools
  in memory; publish/delete booby-trapped); `npm test` 618/619 (invoiceViews
  failure also on main). Not run against production.

### Content automation: plan step failed with CastError on reservedBy

- Problem: every slot on 2026-12-06 failed at "picking a topic" with
  `CastError: Cast to ObjectId failed for value "{ i0, i1, i2, i3 }" at path
"reservedBy"`. The runner handed each stage `structuredClone(job)`, and
  structuredClone turns a MongoDB ObjectId into a plain object, so
  `reserveTopic` saved a non-id. The in-memory test store used string ids and
  structuredClone too, which hid it.
- Behaviour: the runner now copies with `copyForStage` (deep copy that keeps
  ObjectIds/BSON values as they are, copies Dates and Buffers). The fake store
  uses the same copy and compares ids as strings.
- Files: `src/content/runner.js`, `test/support/contentQueueFakes.js`,
  `test/contentQueue.test.js` (+1 regression test with a real ObjectId).
- Validation: the new test fails with structuredClone and passes with the
  fix; `npm test` 601/602 (the one failure, invoiceViews, also fails on main).
  Not yet verified in production.
- Follow-up: today's failed slots stay `failed:plan`; they can be retried
  once the phase 6 actions are deployed, or tomorrow's slots run normally.

### Content automation phase 6: job detail and retry/skip/run-now actions

- Problem: the CRM slot board was read-only; a failed or missed slot could
  only wait for the next day, and the watchdog could only be seen after its
  first 10-minute run.
- Behaviour: new `GET /v1/crm/content-automation/jobs/:key` (full job:
  article, images, checks, draft, history, possible actions) and
  `POST .../jobs/:key/retry|skip|run-now` plus `POST .../run/watchdog|dispatcher`.
  Writes are conditional on the status the CRM saw and on the job not being
  leased (409 `JOB_CHANGED` otherwise); retry is refused when a spare post
  already took the slot; nothing publishes. New terminal status `skipped`
  (daily summary lists it). Board `health` gains `watchdogJob` and the
  watchdog's storage reading.
- Files: `src/content/jobActions.js` (new), `src/content/statuses.js`,
  `src/content/board.js`, `src/content/dailySummary.js`,
  `src/controllers/crm/contentAutomation.js`,
  `src/routes/crm/contentAutomation.js`, `src/docs/contentAutomation.js`,
  `swagger-output.json`, `test/contentJobActions.test.js` (new, 11),
  `docs/CONTENT_AUTOMATION.md`, `docs/PROJECT_MAP.md`.
- Validation: `node --test test/contentJobActions.test.js` 11/11;
  `npm test` 611/612 (the one failure, invoiceViews "builds separate admin
  and customer invoice destinations", also fails on main); `npm run swagger`
  adds only the five new paths. Not run against production.
- Follow-up: CRM buttons are in AQUACRM25DEV feat/content-phase6.

## 2026-12-05

### Content automation phase 5: watchdog, nightly spare posts, daily summary

- Request/problem: add the watchdog (and the rest of phase 5).
- Changes/result: built-in jobs `content-watchdog` (every 10 min),
  `content-buffer-refill` (01:00) and `content-daily-summary` (18:00),
  seeded off and switched with the Content Automation setting. Watchdog
  reports a missing/off/stalled/failing blog job, a missing Anthropic key,
  at-risk and stuck slots, an empty buffer, Cloudinary usage ≥ 85% and low
  disk; Discord alerts throttled to once per 6 h per problem; findings shown
  on the slot board (`health` in `GET /jobs`). Spare jobs stop at `buffer`
  and mark their topic used; the board also lists spares drafted for the
  day. One JSON log line per dispatcher and watchdog run.
- Files: `src/content/{watchdog,bufferRefill,dailySummary,maintenance}.js`
  (new), `src/models/content/contentWatchdog.js` (new),
  `src/content/{alerts,board,dispatcher,runner,schedulerSync}.js`,
  `src/content/channels/blog/{index,repo}.js`,
  `src/services/scheduler/{index,actions}.js`, `src/docs/contentAutomation.js`,
  `swagger-output.json`, `test/contentWatchdog.test.js` (new),
  `test/contentDraft.test.js`, `docs/CONTENT_AUTOMATION.md`.
- Validation: `node --test` 597/598 (only the existing `invoiceViews.test.js`
  failure); watchdog tests 11/11. Unit tests only.
- Limitations/follow-up: the first nightly refill writes up to
  `bufferTarget` (default 5) extra articles; later nights only replace used
  ones.

### Easy invoice drafts: complete without a live lock

- Request/problem: creating an invoice from a draft could leave the draft
  open (complete required this device's live lock; a lapsed lock returned
  LOCK_EXPIRED and the CRM ignored it).
- Changes/result: `POST /v1/crm/easy-invoice-drafts/:id/complete` now
  follows the discard rule: allowed unless someone else is editing right now
  (DRAFT_LOCKED); compare-and-set on `rev`; repeating it for the same
  invoice returns the closed draft, another invoice gets DRAFT_CLOSED.
- Files: `src/controllers/crm/easyInvoiceDrafts.js`,
  `test/easyInvoiceDrafts.test.js`.
- Validation: `node --test test/easyInvoiceDrafts.test.js` 15/15.
- Limitations/follow-up: CRM fix in AQUACRM25DEV fix/easy-draft-close.

### Content automation phase 4: drafts, buffer fallback, alerts; slot board API

- Request/problem: finish the pipeline with the draft step and give the CRM
  a place to watch progress (read-only slot board, asked for before Phase 4).
- Changes/result: `draft` stage creates an UNPUBLISHED draft through the
  existing MCP blog tools (narrow facade: upload, create, attach, read; no
  publish scope or function), attaches the banner without a logo overlay,
  reads the draft back and deletes it on any mismatch; crashed attempts are
  adopted, not duplicated; topic marked used. Buffer fallback promotes a
  spare job when a slot fails or misses its deadline (`fillsSlot`/`filledBy`
  on `content_jobs`). Discord alerts for drafted/failed/missed/buffer used.
  New read-only `GET /v1/crm/content-automation/jobs` (settings.read) with
  Swagger contract.
- Files: `src/content/channels/blog/{stages,deps,repo,index}.js`,
  `src/content/{alerts,board,dispatcher,runner}.js`,
  `src/content/queue/mongoStore.js`, `src/models/content/contentJob.js`,
  `src/controllers/crm/contentAutomation.js`,
  `src/routes/crm/contentAutomation.js`, `src/docs/contentAutomation.js`,
  `swagger-output.json`, `test/contentDraft.test.js`,
  `test/contentBlogStages.test.js`, `test/contentQueue.test.js`,
  `test/support/contentQueueFakes.js`, `docs/CONTENT_AUTOMATION.md`,
  `docs/PROJECT_MAP.md`.
- Validation: content tests 78/78; `node --test` 586/587 (only the existing
  `invoiceViews.test.js` failure); `npm run swagger` succeeded and the new
  operation is grouped under CRM / Content Automation. Unit tests only; no
  real provider, Cloudinary or database calls.
- Limitations/follow-up: no spare posts exist until Phase 5 (nightly
  refill). pm2/Jenkins shutdown change still not approved.

### Content automation phase 3: generation stages, sharp and fonts

- Request/problem: build the plan, write, image, brand and validate stages
  (Claude Haiku 5.5 writing SEO-friendly posts in the existing blog format),
  with sharp and bundled fonts approved for the banner.
- Changes/result: blog channel stages in `src/content/channels/blog/`:
  topic planning with a topic pool and duplicate checks (slug, title
  trigrams, Cloudflare embeddings when configured, kept in `blogs_index`);
  article writing through Claude structured outputs validated with zod, then
  the existing `normalizeGeneratedBlog` payload and SEO checks; illustration
  (SVG by Claude, sanitized, or Cloudflare → Gemini → SVG); 1920×1080 WebP
  banner composed with sharp around the real logo file in a reserved zone;
  final validation. Images stored in Cloudinary via the existing MCP uploader.
  Runner now also saves job fields set by intermediate stages (topic).
  Provider errors carry `retryable` (missing/invalid key, unknown model fail
  at once). Stage limits: plan 150 s, image 300 s. No draft step yet
  (Phase 4): finished jobs wait at `ready`. Dependency `sharp` ^0.35.6;
  fonts Playfair Display Bold and Inter (OFL) in `assets/fonts/`; Dockerfile
  installs fontconfig, registers the fonts and checks them with `fc-list`.
- Files: `src/content/channels/blog/{index,stages,prompts,seo,repo,deps}.js`,
  `src/content/providers/{claude,images,result}.js`,
  `src/content/lib/{banner,dedupe,svg,timeout}.js`, `src/content/runner.js`,
  `src/content/dispatcher.js`, `src/content/queue/mongoStore.js`,
  `src/models/content/contentTopic.js`, `assets/fonts/*`, `Dockerfile`,
  `package.json`, `package-lock.json`, `test/contentBlogStages.test.js`,
  `test/support/contentBlogFakes.js`, `test/contentQueue.test.js`,
  `test/contentMongoStore.test.js`, `test/support/contentQueueFakes.js`,
  `docs/CONTENT_AUTOMATION.md`, `docs/PROJECT_MAP.md`.
- Validation: `node --check` on changed files; content tests 42/42;
  `node --test` 578/579 (only failure is the existing `invoiceViews.test.js`
  one). A sample banner was rendered locally with the real logo and reviewed
  visually. No real Claude, Cloudflare, Gemini or Cloudinary calls were made;
  the Docker build was not run (Docker is not installed on this machine).
- Limitations/follow-up: Phase 4 adds the draft step. The production
  shutdown change (pm2 kill timeout, Jenkins `docker stop -t 60`) is still
  not approved, so it was not made.

### Content automation phase 1: settings, credentials, provider tests

- Request/problem: automated blog-draft pipeline (3 slots a day, drafts only,
  never published). Phase 1 needs settings and API keys in the database,
  managed from a CRM screen, with no new environment variables.
- Changes/result: settings service `src/content/settings.js`
  (`getContentSettings`, `getSecret`, 60 s cache, `invalidate`, `onChange`)
  on the existing encrypted aqua-env store: settings JSON in
  `CONTENT_AUTOMATION`, credentials in `CONTENT_ANTHROPIC_API_KEY`,
  `CONTENT_ANTHROPIC_MODEL` (default `claude-haiku-5-5`),
  `CONTENT_CLOUDFLARE_ACCOUNT_ID`, `CONTENT_CLOUDFLARE_API_TOKEN`,
  `CONTENT_DISCORD_WEBHOOK`; the existing `GEMINI_KEY` is reused read-only.
  zod validation with field-path error details. Provider tests
  (Anthropic via the official SDK, Cloudflare embedding, Gemini model lookup,
  Discord test post). `withTimeout`/`fetchWithTimeout` and the pipeline time
  limits. CRM routes `/v1/crm/content-automation` (settings.read/manage),
  audited without values; Swagger contracts. Dependency `@anthropic-ai/sdk`
  ^1.17.0 added (npm also pruned two nested mongoose lockfile entries).
  `enabled` is stored but nothing runs yet (scheduler is phase 2).
- Files: `src/content/settings.js`, `src/content/lib/timeout.js`,
  `src/content/providers/{anthropic,cloudflare,gemini,discord,result,index}.js`,
  `src/controllers/crm/contentAutomation.js`,
  `src/routes/crm/contentAutomation.js`, `src/docs/contentAutomation.js`,
  `src/docs/routeGroups.js`, `swagger-autogen.js`, `swagger-output.json`,
  `app.js`, `package.json`, `package-lock.json`,
  `test/contentSettings.test.js`, `test/contentProviders.test.js`,
  `test/contentTimeout.test.js`, `test/support/contentFakes.js`,
  `docs/CONTENT_AUTOMATION.md`, `docs/README.md`, `docs/PROJECT_MAP.md`.
- Validation: `node --test test/content*.test.js` 28/28 pass (unit tests with
  fake model, SDK client and fetch; no real API calls);
  `test/aquaEnv.test.js` and `test/routeGroups.test.js` pass; `npm run
swagger` regenerated (three new paths under "CRM / Content Automation").
  ESLint not used as a gate: the Airbnb config reports quote errors across
  the existing codebase; files formatted with Prettier. No live provider call
  or server start was made.
- Limitations/follow-up: phases 2-6 (models, scheduler, stages, draft step,
  reliability, CRM board). Phase 3 needs `sharp`, bundled fonts and a
  Dockerfile change (pending approval).

## 2026-11-27

### Easy invoice drafts shared across devices, one editor at a time

- Request/problem: the CRM Easy invoice page (/invoice/easy) kept drafts in one
  browser only. Staff want every unfinished draft visible on any device, which
  devices were used, and to be told when someone else is editing.
- Changes/result: new `EasyInvoiceDraft` model and
  `/v1/crm/easy-invoice-drafts` routes (`invoices.manage`): list open drafts
  (all staff), create, get, save, heartbeat, claim (force = take over),
  release, complete (with invoiceId) and discard. One editor at a time: the
  `editor` lock is held by one staff member on one device and is free after
  45 s without a heartbeat (`LOCK_TTL_MS`). Saves/heartbeats only match an open
  draft whose live lock this device holds; lock changes compare-and-set on
  `rev`. Each draft records the devices used (label, staff, first/last seen)
  and the last 30 events (created, claimed, taken_over with who lost it,
  released, completed, discarded). Responses never include other devices' ids;
  they flag `thisDevice` instead. Content is the CRM page state, max 64 KB.
- Files: `src/models/crm/easyInvoiceDraft.js`, `src/services/crm/easyInvoiceDrafts.js`,
  `src/controllers/crm/easyInvoiceDrafts.js`, `src/routes/crm/easyInvoiceDrafts.js`,
  `app.js`, `src/docs/routeGroups.js`, `test/easyInvoiceDrafts.test.js`,
  `swagger-output.json`.
- Validation: `node --test test/easyInvoiceDrafts.test.js` 12/12 pass (model
  mocked, no database). Full `node --test`: 496 pass, 1 fail ("builds separate
  admin and customer invoice destinations from one id"), which fails the same
  way on `origin/main`. `npm run swagger` regenerated; the new paths are under
  "CRM / Invoices / Easy invoice drafts". The committed swagger file was
  already behind `main`, so its diff also contains other routes.
- Limitations/follow-up: presence is by polling (CRM: 15 s heartbeat while
  editing, 5 s while viewing, 10 s list), so notices can lag a few seconds; no
  push/bell notification. Open drafts are never deleted automatically.

## 2026-11-23

### Transit V1: transporter deliveries, pricing, payments and settlement

- Request/problem: transporters need to turn a free-text delivery note into a
  customer invoice with a road-distance transport charge from the warehouse,
  record what the customer paid, and get settled; admins need editable
  pricing, verification, settlement, rate comparisons and reports.
- Changes/result: new `/v1/crm/transit` module (docs/TRANSIT.md). Reuses
  `persistInvoice`/`validateInvoicePayload`/`assertInvoiceStock` (invoice
  numbering and stock), the CRM quick-paste Gemini extractor
  (`buildQuickDraft`, `loadQuickCatalog`, `loadStock`), `toInvoicePayload`,
  `deliverInvoiceWithSmsFallback`, `writeAudit`, and the storefront-account
  invoice linking rule. New reusable pieces: routing provider interface with a
  Google Maps implementation (`src/services/routing/`), pure pricing/payment
  rules, rate comparison service, `requireAnyPermission` middleware. Rate
  cards, warehouse and Porter/Rapido benchmarks live in MongoDB; the initial
  V1 card (₹350 / ₹400 / ₹500, ₹100 cash incentive) is written only by
  `npm run transit:seed-pricing -- --apply`. Transit route/price snapshots are
  immutable outside an audited correction (model guard); invoices get optional
  `sourceTransitId` (partial unique index) and `transitDelivery`, which invoice
  create/update drop. New permissions `transit.operate/read/manage/settle`.
  Regenerated `swagger-output.json`; it also picked up three existing routes
  missing from the committed file (`/v1/webhooks/payments/phonepe`,
  `/v1/invoices/public/{id}/preview`, `/v1/crm/ai/invoice/quick-draft`).
- Files: `app.js`, `package.json`, `.env.example`, `swagger-output.json`,
  `src/constants/permissions.js`, `src/middleware/permissions.js`,
  `src/models/crm/invoice.js`, `src/controllers/crm/invoice.js`,
  `src/docs/routeGroups.js`, `src/models/transit/*`, `src/services/transit/*`,
  `src/services/routing/*`, `src/controllers/crm/transit.js`,
  `src/routes/crm/transit.js`, `src/scripts/transit-seed-pricing.js`,
  `test/transit.test.js`, `test/support/mcpFakes.js` (`$gte`),
  `docs/TRANSIT.md`, `docs/PROJECT_MAP.md`.
- Validation: `node --test test/transit.test.js`: 33/33 pass (in-memory store,
  fake routing/Gemini/WhatsApp; route permission tests over HTTP with mocked
  staff lookup). Model hooks checked against real Mongoose query objects
  without a database. `npm test`: 483/484; the one failure is the existing
  `test/invoiceViews.test.js` "builds separate admin and customer invoice
  destinations from one id". `npm run swagger`: 19 transit operations under
  "CRM / Transit". Not run: anything against MongoDB, Google Maps, Gemini or
  Fast2SMS; nothing deployed or seeded.
- Limitations/follow-up: needs `GOOGLE_MAPS_API_KEY` (Geocoding + Routes
  API), the warehouse location, a rate card and a Transporter role before use.
  No CRM screens yet. No official Porter/Rapido quote API (benchmarks are
  admin-entered). UPI/card collections are verified by admins, not by the
  payment provider. Correcting a delivery does not re-send the invoice.

### Transit: keyless OpenStreetMap routing as the default

- Request/problem: no Google Maps API key will be provided, so Transit could
  not price any delivery (`ROUTING_NOT_CONFIGURED`).
- Changes/result: new routing provider `osm` (`src/services/routing/osm.js`):
  Nominatim geocoding (India only, biased 60 km around the warehouse, one
  request per second queued per process, identifying User-Agent) and OSRM car
  routing (`routing.openstreetmap.de`). Same rules as the Google provider:
  imprecise (place_rank < 28) or several distinct matches are ambiguous, a
  failed or missing route blocks pricing. Also refuses a route when either end
  snaps more than 500 m to a road, so a distance is never short. OSRM returns
  the same encoded-polyline format as Google. `TRANSIT_ROUTING_PROVIDER` now
  defaults to `osm`; `google` still works with a key. Optional
  `TRANSIT_NOMINATIM_URL`, `TRANSIT_OSRM_URL`, `TRANSIT_OSM_USER_AGENT`.
- Files: `src/services/routing/osm.js` (new), `src/services/routing/index.js`,
  `test/transit.test.js`, `.env.example`, `docs/TRANSIT.md`,
  `docs/PROJECT_MAP.md`.
- Validation: `node --test test/transit.test.js`: 34/34 pass (new test with a
  fake HTTP client: default provider, classification, throttle, lng/lat order,
  no-route, off-road snap, provider error, network failure). `npm test`:
  484/485; the one failure is the existing `test/invoiceViews.test.js`
  "builds separate admin and customer invoice destinations from one id"
  (fails the same way on `main`). Not run: any live call to Nominatim or OSRM.
- Limitations/follow-up: public OSM servers have no uptime guarantee and OSM
  address coverage is thin outside cities, so most deliveries will need a
  pinned location; self-host if volume grows.

## 2026-11-21

### Keep PhonePe's reason when a payment can't start

- Request/problem: a payment-link "initiate" failed after the v2 switch, but
  the reason was thrown away: the customer saw "Could not start the payment",
  nothing was logged, and the attempt kept no error. `statusHistory` entries
  also silently dropped their `note` (not in the schema).
- Changes/result: on a gateway refusal the payment-link service logs and
  stores PhonePe's code and message on the attempt (`gatewayResponse.error`
  / `.message`, `statusHistory[].note`) and returns
  `details.reason` (for example `PHONEPE_AUTH_FAILED`, `KEY_NOT_CONFIGURED`)
  with the 502. Checkout (`POST /v1/payments`) logs the same. `note` added to
  the `PaymentAttempt.statusHistory` schema. No request bodies, headers or
  credentials are logged.
- Files: `src/services/offlinePayments/service.js`
  (`gatewayFailureReason`), `src/controllers/payments.js`,
  `src/models/paymentAttempt.js`, `test/offlinePayments.test.js`.
- Validation: `npm test` 450/451 (same pre-existing `invoiceViews` failure);
  2 new tests.
- Limitations/follow-up: the failing initiate itself is not diagnosed yet;
  the next failure will show its reason.

### Jenkinsfile: health check retries; secrets via env file

- Request/problem: the deploy of PR #76 was marked FAILURE although the new
  container came up: the check ran `curl /v1/status` once after a fixed 8 s,
  before the app had connected to MongoDB and loaded aqua-env. The job's
  inline script also passes every secret as `docker run -e NAME=value`, which
  Jenkins prints in the build log.
- Changes/result: new `Jenkinsfile` (same stages as the inline job). Verify
  retries `/v1/status` every 2 s for up to 90 s and stops early if the
  container exits; logs are printed only on failure. Secrets come from a
  Secret-file credential via `--env-file`; every `sh` step starts with
  `set +x`. Setup steps in `docs/DEPLOY_JENKINS.md`.
- Files: `Jenkinsfile` (new), `docs/DEPLOY_JENKINS.md` (new),
  `docs/README.md`.
- Validation: static review only; the Jenkins job was not changed or run.
  Live check of the previous deploy: `GET /v1/status` 200 and the new
  PhonePe webhook route answering on 2026-11-21.
- Limitations/follow-up: takes effect only after the job is switched to
  "Pipeline script from SCM" and the `aquakart-backend-env` credential exists
  (credential IDs may need adjusting). Secrets already printed in old build
  logs still need rotating.

### PhonePe Standard Checkout v2 behind PHONEPE_API_VERSION

- Request/problem: card and UPI payments fail on the PhonePe page for payment
  links (and possibly checkout) on every device. The backend used PhonePe's
  v1 API (`/pg/v1/pay`, salt-key `X-VERIFY`), which PhonePe has deprecated.
  The exact PhonePe error has not been seen yet, so v1 is the likely cause,
  not a confirmed one.
- Changes/result: `src/services/gateways/phonepe.js` now has v1 (default) and
  v2 (Standard Checkout: OAuth token, `/checkout/v2/pay`,
  `/checkout/v2/order/{id}/status`) behind the same
  `createPhonePePayment` / `verifyPhonePePayment` interface, chosen by
  `PHONEPE_API_VERSION`. v2 token cached per process, renewed 5 min before
  expiry, one retry on 401. New `isPhonePeConfigured()` replaces the
  `PHONEPE_MERCHANTID && PHONEPE_KEY` checks. The legacy `/v1/order/pay` and
  `/v1/phonepe-verify/:id` now use the shared gateway (logic moved into
  `reconcileLegacyOrder`; behaviour unchanged on v1). New v2 webhook
  `POST /v1/webhooks/payments/phonepe` (dashboard-configured, optional SHA
  auth via `PHONEPE_WEBHOOK_USERNAME/PASSWORD`) settles checkout, payment
  link and legacy orders from the status API. Payment links pass
  `expireAfter` = attempt TTL. `paymentModes` accepts v2 `NET_BANKING`.
- Files: `src/services/gateways/phonepe.js`,
  `src/controllers/phonepeGateway.js`, `src/controllers/payments.js`,
  `src/routes/payments.js`, `src/services/offlinePayments/mongoStore.js`,
  `src/services/offlinePayments/rules.js`,
  `src/services/offlinePayments/service.js`, `test/phonepeGateway.test.js`
  (new), `test/legacyOrders.test.js`, `.env.example`,
  `docs/PHONEPE_GATEWAY.md` (new), `docs/README.md`, `docs/PROJECT_MAP.md`,
  `docs/COMMERCE_PLATFORM_API.md`.
- Validation: `node --test test/phonepeGateway.test.js` 14/14;
  `npm test` 448/449 (the failing `invoiceViews` "builds separate admin and
  customer invoice destinations from one id" also fails on `main`);
  `npm run swagger` lists the new route under Payments (generated file not
  committed: it also carries unrelated drift). v2 request shapes come from
  PhonePe's developer docs (Authorization, Create Payment, Order Status,
  Webhook pages, read 2026-11-21); no call to PhonePe was made.
- Limitations/follow-up: needs v2 credentials from PhonePe, the dashboard
  webhook, and `PHONEPE_API_VERSION=v2` + restart. Not verified against
  PhonePe sandbox or production. The webhook `Authorization` format is only
  described as SHA256(username:password) in the docs; hex with or without a
  `SHA256 ` prefix is accepted. `POST /v1/crm/phonepe/payment-link`
  (`/v3/payLink/init`) stays v1.

### Customer sign-out revokes the session token (logged late)

- Request/problem: `POST /v1/auth/logout` did nothing, so a signed-out
  customer's 30-day token kept working. Merged 2026-11-20 as PR #75 without a
  log entry; recorded here.
- Changes/result: `RevokedSession` (token SHA-256, TTL to the token's expiry);
  customer auth middleware refuses revoked tokens (401 `SESSION_REVOKED`);
  logout needs no valid session and always answers 200 (503 if the revoke
  can't be stored).
- Files: `src/models/revokedSession.js`,
  `src/services/auth/sessionRevocation.js`, `src/controllers/googleAuth.js`,
  `src/routes/googleAuth.js`, `src/middleware/user.js`,
  `src/middleware/optionalUser.js`, `src/middleware/googleSession.js`,
  `src/controllers/user.js`, `test/sessionRevocation.test.js`.
- Validation: at the time, `npm test` 434/435 (same pre-existing failure).
  Live: `POST https://api.aquakart.co.in/v1/auth/logout` without a token
  answered 200 on 2026-11-20.
- Limitations/follow-up: staff (CRM) tokens are not covered.

## 2026-11-20

### Payment-success notifications: admin order alert, order confirmation, payment receipt

- Request/problem: after a successful payment nobody was alerted at the
  store, storefront checkout customers got no confirmation, and payment-link
  customers only got the generic invoice message. The admin number
  9014774667 should hear about every paid order, and purchasers should get
  their order or invoice link, all through Fast2SMS templates.
- Changes/result:
  - New `src/services/notifications/paymentNotifications.js` with three
    events (`adminOrderAlert`, `orderConfirmed`, `paymentReceived`): Fast2SMS
    WhatsApp template first, DLT SMS fallback, template IDs from env, skipped
    when unconfigured, deduplicated through `NotificationLog.dedupeKey` (a
    failed send is retried by a later call), run in the background so it never
    blocks or fails a payment.
  - Storefront checkout `finalize` and the legacy PhonePe callback send the
    admin alert and the order confirmation (with `/order/<transactionId>`)
    once an order is newly paid. The legacy free-text whatsera message is sent
    only while the order-confirmed template is unset.
  - Payment links: admin alert when the link is verified paid (even if stock
    blocks the invoice); receipt with invoice link once the invoice exists.
    With that template set, `persistInvoice(payload, { autoDeliver: false })`
    skips the generic invoice message; if the receipt fails, the generic
    invoice template is sent under its usual dedupe key.
  - CRM "create invoice from e-commerce order" now sends the customer the
    existing invoice template (same dedupe key as other auto-sent invoices).
  - Fix: template variables containing `|` (invoice and pre-invoice numbers)
    shifted all later Fast2SMS variables; `joinTemplateVariables` now replaces
    `|` with `/` for WhatsApp and SMS, including the existing invoice template.
  - `NotificationLog` gains `event` and `reference` (additive).
- Files: `src/services/notifications/paymentNotifications.js`,
  `src/services/notifications/fast2SmsWhatsApp.js`,
  `src/services/notifications/fast2SmsSms.js`, `src/models/crm/notificationLog.js`,
  `src/controllers/payments.js`, `src/controllers/phonepeGateway.js`,
  `src/services/offlinePayments/service.js`, `src/services/offlinePayments/index.js`,
  `src/controllers/crm/invoice.js`, `src/controllers/crm/orderInvoice.js`,
  `test/paymentNotifications.test.js`, `test/offlinePayments.test.js`,
  `.env.example`, `docs/PAYMENT_NOTIFICATIONS.md`, `docs/FAST2SMS_WHATSAPP.md`,
  `docs/OFFLINE_PAYMENT_LINKS.md`, `docs/README.md`, `docs/PROJECT_MAP.md`,
  `docs/CHANGELOG.md`.
- Validation: `node --check` on each changed source file passed;
  `node --test test/paymentNotifications.test.js test/offlinePayments.test.js
test/fast2SmsSms.test.js test/fast2SmsWhatsApp.test.js` 45/45 passed (fake
  providers and in-memory stores); `npm test` 378/379, the one failure being
  the existing `invoiceViews.test.js` destinations test. No live Fast2SMS send
  was made. No API contract changed, so Swagger was not regenerated.
- Limitations/follow-up: the six templates must be created and approved in
  Fast2SMS (texts in `docs/PAYMENT_NOTIFICATIONS.md`) and their IDs set in the
  deployment environment; until then only the existing behaviour runs. The
  admin number must accept WhatsApp templates from the business number.
  Storefront orders still get their invoice only when CRM generates it.

### Payment notification template formats

- Request/problem: the Fast2SMS templates for the payment notifications
  needed submission-ready formats.
- Changes/result: `docs/PAYMENT_NOTIFICATIONS.md` now gives, for each of the
  three events, the WhatsApp template name, category, language, header, body,
  footer and a sample value per variable, and the DLT SMS text with its
  content type, plus Meta/DLT approval notes (URL whitelisting, 30-character
  DLT variables). Variable order is unchanged and matches
  `src/services/notifications/paymentNotifications.js`.
- Files: `docs/PAYMENT_NOTIFICATIONS.md`, `docs/CHANGELOG.md`.
- Validation: static review of each template's variable order against the
  service and `test/paymentNotifications.test.js`. No code changed; nothing
  was submitted to Fast2SMS or Meta.
- Limitations/follow-up: templates still need to be created and approved, and
  their IDs set in the environment.

### Payment link request notification and template list

- Request/problem: payment links created in the CRM were only returned to
  staff, who had to forward them by hand; the user asked for a Fast2SMS
  template for the payment-link request and a list of all templates.
- Changes/result:
  - New `paymentLinkRequest` event (WhatsApp only, since the 43-character
    `/pay/{token}` cannot fit a 30-character DLT variable). Creating or
    regenerating a pre-invoice/quotation payment link sends the customer name,
    document number, amount, link and India-time expiry to the document's
    mobile, once per link id, in the background.
  - `POST /v1/crm/pre-invoices/:id/payment-link` and
    `POST /v1/crm/quotations/:id/payment-link` accept an optional body
    `{ "notifyCustomer": false }` and return `customerNotification`
    (`queued`, `not_configured`, `disabled`). Swagger updated.
  - Docs: template 4 format and a template list (4 WhatsApp + 3 DLT SMS new
    templates, plus the existing invoice template).
- Files: `src/services/notifications/paymentNotifications.js`,
  `src/services/offlinePayments/service.js`, `src/services/offlinePayments/index.js`,
  `src/controllers/offlinePayments.js`, `src/docs/offlinePayments.js`,
  `swagger-output.json`, `test/paymentNotifications.test.js`,
  `test/offlinePayments.test.js`, `.env.example`, `docs/PAYMENT_NOTIFICATIONS.md`,
  `docs/OFFLINE_PAYMENT_LINKS.md`, `docs/CHANGELOG.md`.
- Validation: `node --check` on changed source files passed; `node --test
test/paymentNotifications.test.js test/offlinePayments.test.js
test/fast2SmsSms.test.js test/fast2SmsWhatsApp.test.js` 47/47 passed; `npm
test` 380/381, the one failure being the existing `invoiceViews.test.js`
  destinations test; `npm run swagger` succeeded and the payment-link POST
  shows the optional body and `customerNotification` (`swagger-output.json`
  already had uncommitted changes before this task). No live Fast2SMS send.
- Limitations/follow-up: the template must be approved and
  `FAST2SMS_WHATSAPP_PAYMENT_LINK_MESSAGE_ID` set; until then the response
  says `not_configured` and staff share the URL as before. The CRM can show
  `customerNotification` and offer a "don't send" option.

### Payment link "Send" endpoint for the CRM

- Request/problem: the CRM needs a Send button that delivers an existing
  payment link to the customer, in addition to the automatic send on
  create. Only the token hash was stored, so the link could not be rebuilt.
- Changes/result:
  - New `POST /v1/crm/pre-invoices/:id/payment-link/send` and
    `POST /v1/crm/quotations/:id/payment-link/send` (`payments.link.manage`):
    re-send the same active link on WhatsApp (`paymentLinkRequest`), wait
    for Fast2SMS, return `{ sent, channel, sentAt, link }`; errors
    `NO_ACTIVE_LINK`, `LINK_OUTDATED`, `LINK_RESEND_UNAVAILABLE`,
    `ALREADY_SENT` (429, once a minute per link), `SEND_FAILED` (502),
    `NOTIFICATIONS_NOT_CONFIGURED` (503). Audited as `payment_link.sent`.
  - New links store the token sealed with AES-256-GCM (`tokenSealed`), key
    from `PAYMENT_LINK_TOKEN_KEY` or derived from `JWT_SECRET`. Lookup still
    uses the hash; no API returns the sealed value.
- Files: `src/services/offlinePayments/rules.js`,
  `src/services/offlinePayments/service.js`, `src/services/offlinePayments/index.js`,
  `src/models/offlinePaymentLink.js`, `src/services/notifications/paymentNotifications.js`,
  `src/controllers/offlinePayments.js`, `src/routes/crm/preInvoice.js`,
  `src/docs/offlinePayments.js`, `swagger-output.json`,
  `test/offlinePayments.test.js`, `.env.example`,
  `docs/OFFLINE_PAYMENT_LINKS.md`, `docs/PAYMENT_NOTIFICATIONS.md`, `docs/CHANGELOG.md`.
- Validation: `node --check` on changed files passed; `node --test
test/offlinePayments.test.js test/paymentNotifications.test.js` 43/43
  passed; `npm test` 382/383 (existing `invoiceViews.test.js` failure);
  `npm run swagger` shows both `/send` operations. No live send.
- Limitations/follow-up: links created before this deploy cannot be re-sent
  (`LINK_RESEND_UNAVAILABLE`); regenerate them. Rotating the key has the
  same effect on existing links.

### Backend dependency minor/patch update

- Request/problem: update backend packages.
- Changes/result: `npm install` to the latest in-range versions: axios
  1.21.1, dotenv 18.0.10, express-fileupload 1.6.0, express-rate-limit
  8.7.5, firebase-admin 14.5.1, mongoose 9.12.2, nodemailer 10.6.0,
  sanitize-html 2.18.2; dev: lint-staged 17.6.1, prettier 3.10.1. ESLint
  stays 8.57.1 (Airbnb config needs ESLint 8). `pnpm-lock.yaml` was not
  touched (npm is the documented manager).
- Files: `package.json`, `package-lock.json`, `docs/CHANGELOG.md`.
- Validation: `npm outdated` lists only eslint; importing `app.js` succeeded;
  `npm test` 382/383 (existing `invoiceViews.test.js` failure, unrelated).
- Limitations/follow-up: `npm audit` reports 8 transitive advisories (1 low,
  7 moderate, e.g. `minimatch` under `swagger-jsdoc`/Firestore); the offered
  fix is a breaking `npm audit fix --force`, not applied.

### MCP: import a blog banner from Google Drive server-side

- Request/problem: chat clients (Claude Chat, ChatGPT) could only set a blog
  banner by uploading bytes themselves (base64, ChatGPT file param or a
  curl PUT to a signed URL). They need a single MCP call that imports a
  banner from the Aquakart Google Drive folder and attaches it to a draft.
- Changes/result: new tool `aquakart_import_blog_banner`
  (`blogs:write` + `media:upload`). Reads Drive with a read-only service
  account (signed JWT, no new dependency), restricted to
  `GOOGLE_DRIVE_BANNER_FOLDER_IDS` and subfolders; validates trash state,
  MIME type, declared and streamed size, real format from the bytes and
  dimensions from the image header; stores through the existing
  `saveImage` pipeline (SHA-256 de-duplication, `AquaMcpMedia` now records
  `source: "google-drive"` and `sourceRef`); applies the logo by
  `logoMode` (caller > Drive `aquakartLogo` property > default, never from
  pixels); refuses to replace a banner without `replaceExisting`; attaches
  with a revision-checked update (exactly one title image even under
  concurrent calls); reads the blog back and returns `verification`.
  Idempotent with an explicit key or one derived from blog, file id, file
  version and options; same file version already attached returns
  `alreadyAttached` without downloading. Retryable `DRIVE_UNAVAILABLE` /
  `IMAGE_STORAGE_FAILED`; an unused fresh upload is released when a race is
  lost. Structured `mcp.blog.import_banner` log line with `correlationId`;
  no tokens, keys or signed URLs in results, errors or logs. Existing upload
  tools unchanged (shared `titleImageFor` helper only). Not deployed.
- Files: `src/services/mcp/googleDrive.js` (new),
  `src/services/mcp/blogTools.js`, `src/services/mcp/server.js`,
  `src/services/mcp/config.js`, `src/services/mcp/index.js`,
  `src/services/mcp/errors.js`, `src/models/mcp/mcpMedia.js`,
  `src/validators/mcp/blog.js` (`imageDimensions`), `src/docs/mcp.js`,
  `swagger-output.json`, `test/mcpBannerImport.test.js` (new),
  `test/mcpServer.test.js`, `.env.example`, `docs/MCP_BLOG_PUBLISHING.md`,
  `docs/PROJECT_MAP.md`, `docs/CHANGELOG.md`.
- Validation: `node --check` on changed files passed;
  `node --test test/mcpBannerImport.test.js` 15/15 (mocked Drive and
  Cloudinary: success, folder/permission refusals, invalid id, unsupported
  format, size and dimension limits, existing banner, stale revision,
  duplicate retry, Cloudinary failure and retry, concurrency, scope
  enforcement through the real MCP server over an in-memory transport,
  logo selection, header parsing, real Drive client with a fake `fetch`);
  all MCP test files 103/103; `npm test` 397/398 (existing
  `invoiceViews.test.js` failure); `npm run swagger` succeeded (only the MCP
  description changed). ESLint reports only pre-existing style rules
  (repo-wide Prettier/Airbnb conflict). No live Drive, Cloudinary or MCP
  client test was run.
- Limitations/follow-up: needs `GOOGLE_DRIVE_SERVICE_ACCOUNT_EMAIL`,
  `GOOGLE_DRIVE_PRIVATE_KEY`, `GOOGLE_DRIVE_BANNER_FOLDER_IDS` and the folder
  shared with the service account before use. Drive file ids only (no public
  URL source); no Drive search. Acceptance test from Claude Chat still to do
  after deployment, on a disposable draft.

### Social post drafts: MCP create/verify, CRM review, publish after approval

- Request/problem: Claude Code must upload an Instagram/Facebook poster
  with its caption as an unpublished draft (08:30 IST automation from the
  Google Drive content folder), retrieve and verify it; admins review drafts
  in AQUACRM; posting happens only after approval, and until then the poster
  stays in Aquakart's Cloudinary. There was no social collection, no draft
  state for Instagram creatives (temp storage deleted after posting) and no
  CRM social routes.
- Changes/result: new `AquaSocialPost` collection (draft, approved,
  rejected, publishing, published; review, publishing per platform, history,
  unique content key). MCP tools `aquakart_create_social_draft`
  (`social:write` + `media:upload`; poster by `mediaId` or from Drive with
  caption file (.txt/.md/Google Doc) and metadata JSON; idempotent, same
  poster + caption + platforms drafted once), `aquakart_update_social_draft`
  (drafts/rejected only), `aquakart_get_social_draft` and
  `aquakart_list_social_drafts` (`social:read`, with readiness checks), and
  `aquakart_publish_social_post` (`instagram:publish`, approved posts only).
  No MCP approve tool. CRM routes `/v1/crm/social-posts` (list, get, PATCH,
  approve, reject with reason, publish) with new permissions `social.read`,
  `social.manage`, `social.review`. Publishing hands the permanent poster to
  the existing Instagram tools (temporary copy, never-twice publish,
  verification, cleanup) with post-derived idempotency keys; failures return
  the post to approved; concurrent publishes post once. Facebook is stored as
  a target and reported `unsupported`. Reused the Drive banner-import code
  by extracting `driveImport.js` (folder/type/size/dimension checks, text and
  JSON reads); `googleDrive.js` gained Google Doc export; `blogTools`
  exposes `storeImage`. Posters used by social posts are never deleted by
  blog banner replacement. Blog workflow unchanged.
- Files: `src/models/socialPost.js`, `src/services/mcp/socialTools.js`,
  `src/services/mcp/socialSchemas.js`, `src/services/mcp/driveImport.js`,
  `src/controllers/crm/socialPosts.js`, `src/routes/crm/socialPosts.js` (new);
  `src/services/mcp/blogTools.js`, `src/services/mcp/googleDrive.js`,
  `src/services/mcp/index.js`, `src/services/mcp/server.js`,
  `src/services/mcp/store.js`, `src/services/mcp/config.js`,
  `src/routes/mcp.js`, `src/constants/permissions.js`,
  `src/docs/routeGroups.js`, `src/docs/mcp.js`, `app.js`,
  `swagger-output.json`; tests `test/mcpSocialDrafts.test.js`,
  `test/support/driveFakes.js` (new), `test/support/mcpFakes.js`,
  `test/mcpBannerImport.test.js`; docs `docs/SOCIAL_DRAFTS.md` (new),
  `docs/MCP_BLOG_PUBLISHING.md`, `docs/README.md`, `docs/PROJECT_MAP.md`,
  `docs/CHANGELOG.md`.
- Validation: `node --check` on changed files passed;
  `node --test test/mcpSocialDrafts.test.js` 15/15 (uploaded-poster draft
  read back, Drive image + caption + metadata, Google Doc caption, Drive
  refusals, caption/aspect/required-field validation, duplicate and
  concurrent creates, edit rules and stale revisions, CRM review rules,
  publish via the real Instagram tools against fake Meta/Cloudinary
  including failure + retry and concurrent publish, poster protection,
  MCP scope enforcement and output schemas over an in-memory transport, CRM
  controller HTTP mapping); a mutation check confirmed the poster-protection
  test fails without the guard; existing MCP tests unchanged and passing;
  `npm test` 413/414 (existing `invoiceViews.test.js` failure);
  `npm run swagger` lists the six routes under "CRM / Social Posts". No live
  Drive, Cloudinary, Meta or CRM request was made.
- Limitations/follow-up: Facebook posting not implemented; AQUACRM front-end
  screen not built (separate repo); `scheduledFor` is informational (no auto
  posting); new scopes need existing MCP connections to re-authorize and the
  `social.*` permissions assigned to staff roles. The original request text
  was truncated after the data-model section; anything specified after it
  was not implemented.

### Fix Docker build: lockfile out of sync for npm 10

- Request/problem: Jenkins build 260 failed at `npm ci --omit=dev` in the
  Docker image (node:22-alpine, npm 10.9.9): "Missing: gcp-metadata@7.0.1,
  google-logging-utils@1.2.0 from lock file". The dependency update earlier
  today regenerated `package-lock.json` with npm 11, which does not record
  a nested copy for `mongodb@7.8.0`'s optional peer `gcp-metadata ^7.0.1`
  (the hoisted copy is 9.2.2, from firebase-admin); npm 10 requires it.
- Changes/result: regenerated the lockfile with npm 10.9.9
  (`npm install --package-lock-only --ignore-scripts`). Only addition:
  `node_modules/mongoose/node_modules/gcp-metadata` 7.0.1 and
  `node_modules/mongoose/node_modules/google-logging-utils` 1.2.0. No
  `package.json` change.
- Files: `package-lock.json`, `docs/CHANGELOG.md`.
- Validation: reproduced the exact EUSAGE error with
  `npx npm@10.9.9 ci --omit=dev --ignore-scripts --dry-run` before the fix;
  after it, the same command and npm 11 `npm ci --dry-run` succeed; a real
  `npx npm@10.9.9 ci --omit=dev --ignore-scripts` installed 398 packages,
  `app.js` imported, `node --test` 413/414 (existing `invoiceViews.test.js`
  failure). Docker itself was not run locally (not installed); Jenkins run
  after merge is the live check.
- Limitations/follow-up: local npm (11) and the image's npm (10) differ;
  regenerate lockfiles with `npx npm@10.9.9 install --package-lock-only`, or
  align the Docker base image/npm version, to avoid a repeat.

## 2026-11-18

### Offline payment links: CRM integration gaps

- Request/problem: the Aquacrm25 CRM build for pre-invoices and payment links
  reported three backend gaps on PR #67: the link state had no payment attempt
  id to reconcile with, quotation responses carried only the pre-invoice id (no
  number), and `QUOTATION_MOVED_TO_PRE_INVOICE` put `preInvoiceId` at the top
  level instead of in `details`.
- Changes/result:
  - Admin link state (`GET/POST …/payment-link`) now returns `paidAttemptId`
    (null until paid), the id for `POST /v1/crm/payments/:id/reconcile`.
  - Moving a quotation stores `convertedToPreInvoiceNo` on it; cancelling the
    pre-invoice (or a failed move) clears it. `QUOTATION_ALREADY_MOVED` and
    `USE_PRE_INVOICE` details include `preInvoiceNo`.
  - `QUOTATION_MOVED_TO_PRE_INVOICE` adds `details.preInvoiceId`/`preInvoiceNo`;
    the top-level `preInvoiceId` stays for existing callers.
- Files: `src/services/offlinePayments/service.js`,
  `src/services/offlinePayments/preInvoices.js`, `src/models/crm/quotation.js`,
  `src/controllers/crm/quotation.js`, `src/docs/offlinePayments.js`,
  `swagger-output.json`, `test/offlinePayments.test.js`,
  `docs/OFFLINE_PAYMENT_LINKS.md`, `docs/CHANGELOG.md`.
- Validation: `node --check` on each changed source file passed;
  `node --test test/offlinePayments.test.js` 28/28 passed (in-memory store,
  fake gateway); `npm test` 367/368, the one failure being the existing
  `invoiceViews.test.js` destinations test that also fails on `main`;
  `npm run swagger` regenerated, diff limited to the new `paidAttemptId`.
- Limitations/follow-up: quotations moved before this change (dev data only,
  since PR #67 is not merged or deployed) have no `convertedToPreInvoiceNo`;
  they get it only if moved again. Not verified against a live backend.

## 2026-11-17

### MCP: legacy product/coupon reads fixed; logo overlay on by default

- Request/problem: `aquakart_list_products` and `aquakart_list_coupons` failed
  MCP output validation in production (`discountPrice` stored as a string;
  legacy coupons without `status`/`discountType`/`discountValue`). The owner
  also wants the official logo on every blog banner.
- Changes/result: catalogue serializers convert numeric text to numbers and
  tolerate missing fields; legacy coupons read as `archived` percentage coupons
  (the storefront only redeems `status: "active"`), using
  `discountPercentage`/`validity`. `aquakart_attach_image` now applies the logo
  overlay unless `applyBrandLogo: false` is passed (and only when a logo is
  configured). No stored data is changed.
- Files: `src/services/mcp/catalogTools.js`, `src/services/mcp/blogTools.js`,
  `src/services/mcp/server.js`, `test/mcpCatalogTools.test.js`,
  `test/mcpBlogTools.test.js`, `docs/MCP_BLOG_PUBLISHING.md`.
- Validation: `node --check` on the three source files; `node --test
test/mcpCatalogTools.test.js test/mcpBlogTools.test.js test/mcpServer.test.js`
  (32 tests, all pass). Unit tests only; dependencies were installed without
  `pg-sdk-node` (host unreachable from the agent sandbox), `npm ci` not run.
  Not deployed and not verified against production data.
- Limitations/follow-up: the text values remain in MongoDB; other tools that
  read them are unchanged. `MCP_TRUSTED_FILE_HOSTS` still only trusts
  `*.oaiusercontent.com`, so stock-photo URLs cannot be passed as `image`.

### MCP: output-schema mismatches are returned as tool errors

- Request/problem: the owner wants the MCP server to behave cleanly in ChatGPT
  as well. A result that did not match its `outputSchema` surfaced as a
  JSON-RPC `-32602` protocol error for every client.
- Changes/result: the shared tool wrapper validates each successful result
  against the tool's output schema and, on a mismatch, returns an
  `OUTPUT_INVALID` tool error listing the offending fields (keeping
  `operationId` for writes) and logs it.
- Files: `src/services/mcp/server.js`, `test/mcpCatalogTools.test.js`,
  `docs/MCP_BLOG_PUBLISHING.md`.
- Validation: `node --test test/mcpCatalogTools.test.js
test/mcpBlogTools.test.js test/mcpServer.test.js test/mcpInstagram.test.js
test/mcpTaxonomySeo.test.js` (58 tests, all pass). Live read tools for
  blogs, categories, subcategories, SEO, SEO readiness and Instagram were
  called against production from Claude and returned valid results; products
  and coupons stay broken there until this branch is deployed.
- Limitations/follow-up: not exercised from ChatGPT itself. The ChatGPT
  file-download host in `MCP_TRUSTED_FILE_HOSTS` is still the unconfirmed
  default.

### MCP invoice data-quality audit: suggested actions with approved execution

- Request/problem: Add MCP tools that find invoices with missing customer
  addresses and possible duplicate invoices, propose fixes as reviewable
  suggested actions, and apply only explicitly approved fixes. Approved with
  these changes:
  - new `invoices.audit` / `invoices.audit.execute` permissions
  - the duplicate window uses the invoice's own date
  - migrated invoices handled separately
  - quotation and PO documents compared only with their own kind
  - the payment-reference source is stated
  - the existing total logic is reused
  - invoice audit first, as its own PR; the Instagram and blog changes follow
    in a second PR
- Changes/result:
  - **Six MCP tools on the existing `/v1/mcp` server:**
    `aquakart_audit_invoices`, `aquakart_list_invoice_actions`,
    `aquakart_get_invoice_action`, `aquakart_get_invoice_audit_history`
    (scope `invoices:audit`), and `aquakart_execute_invoice_action`,
    `aquakart_ignore_invoice_action` (scope `invoices:actions`).
  - **Scopes:** each needs its new CRM permission (assigned to no role) and
    starts unticked on the consent page.
  - **Scans never change invoices.** Findings become `AquaMcpInvoiceAction`
    records, de-duplicated by a stable `issueKey`. Ignored and executed
    decisions survive re-scans; `dryRun` saves nothing.
  - **Missing addresses:**
    - Detected: null, empty, whitespace and placeholder values. Short
      addresses get a non-executable review.
    - Evidence ranked from the linked `AquaOrder`/`AquaCRMOrder`, then the
      linked quotation, then the `firebaseUid` account, then phone-only
      matches, with documented fixed confidences.
    - Conflicts or several addresses give no automatic suggestion. No
      evidence gives `REQUEST_ADDRESS`.
  - **Duplicates:**
    - Strong signals: same `invoiceNo`, `sourceOrderId`,
      `sourceQuotationId`, or the same `AquaOrder.transactionId` through
      linked orders. `AquaPayment` is not used, because its `invoiceId` is a
      free-form client string.
    - Otherwise the full combination is needed: phone + identical lines +
      identical total (existing `getInvoiceProductPriceTotal`) + invoice
      dates (`parseInvoicePurchaseDate`) within
      `MCP_INVOICE_DUPLICATE_WINDOW_DAYS`.
    - Migrated records are skipped by default; with `includeMigrated` they
      are compared only with each other, on invoice number.
    - Duplicates are never executable: they return a manual
      accounting-review recommendation.
  - **Execution:**
    - Only fills a missing `customerDetails.address`.
    - Requires `approval.confirmed`, `expectedRevision` and an
      idempotency key.
    - Holds an atomic claim, then re-validates the invoice revision, the
      missing address and the evidence (otherwise `stale`).
    - Writes with one conditional update on `updatedAt`, then records
      `AquaAuditLog` before/after.
    - The MCP audit helper now forwards `before`/`after`.
  - **Privacy:** phone numbers are masked in results and stored on actions
    only as a SHA-256 key. Addresses are never logged.
  - **Database:** new collection `aquamcpinvoiceactions`; new non-unique
    `{ invoiceNo: 1 }` index on `AquaInvoice`.
- Files:
  - New: `src/services/mcp/invoiceAuditRules.js`,
    `src/services/mcp/invoiceAuditTools.js`,
    `src/services/mcp/invoiceActionTools.js`,
    `src/services/mcp/invoiceStore.js`,
    `src/services/mcp/invoiceSchemas.js`,
    `src/models/mcp/invoiceAction.js`, `test/mcpInvoiceAudit.test.js`,
    `docs/MCP_INVOICE_AUDIT.md`.
  - Modified: `src/services/mcp/server.js`, `src/services/mcp/index.js`,
    `src/services/mcp/config.js`, `src/services/mcp/consentPage.js`,
    `src/routes/mcp.js`, `src/constants/permissions.js`,
    `src/models/crm/invoice.js` (index only), `src/docs/mcp.js`,
    `swagger-output.json`, `.env.example`, `docs/MCP_BLOG_PUBLISHING.md`,
    `docs/README.md`, `docs/PROJECT_MAP.md`.
- Validation:
  - `node --check` on every changed JS file: OK.
  - `node --test test/mcpInvoiceAudit.test.js`: 27/27 pass (unit tests with
    in-memory fakes, plus MCP-over-in-memory-transport scope and schema
    checks).
  - MCP, invoice, blog regression, route group, role, quotation and service
    reminder suites: 138/139. The full suite (`node --test`): 336/337. In
    both, the only failure is the existing `invoiceViews.test.js` "builds
    separate admin and customer invoice destinations from one id"
    (recorded 2026-11-14; it imports none of the changed files).
  - `npm run swagger`: the only change is the consent endpoint text (MCP
    tools are not REST operations). Output re-formatted with Prettier to
    match the committed file.
  - ESLint on new files: only the repo-wide existing patterns (quotes vs
    Prettier, `.js` import extensions, `_id`, loops). No unused or undefined
    variables. Prettier: clean.
  - Not run: anything against a real MongoDB, `index.js` startup, any live
    MCP call or production request. Nothing deployed.
- Limitations/follow-up:
  - Invoices without `customerPhoneNormalized` are matched only on
    references, not phone.
  - The scan range filters on `createdAt`.
  - There is no CRM review screen (separate repo).
  - The Instagram (logo overlay, metadata, category rotation) and blog
    (`needsTitleImage`, opt-in `onlyIfMissing`) changes are planned for the
    second PR.

### Pre-invoices and admin-created offline payment links (PhonePe)

- Request/problem: Let admins send a customer a payment link for an offline
  sale, against a new pre-invoice document (own number series, stored totals)
  or a quotation. The customer signs in with Google, confirms an address,
  and pays with the existing PhonePe integration. A verified payment creates
  the final invoice exactly once. Approved choices:
  - PhonePe returns to `/pay/{token}?return=1`.
  - Stock short at payment time: the payment is recorded and the invoice is
    retried.
  - The existing quotation convert is blocked once a quotation is moved to a
    pre-invoice.
  - New permissions, assigned to no role.
  - The invoice WhatsApp stays on.
- Corrections to the brief, found in the audit:
  - The existing quotation conversion sets `Sold`, not `Converted`.
  - `persistInvoice` consumes stock (it throws when stock is short) and sends
    WhatsApp.
  - PhonePe's return URL was hardcoded.
  - `verifyPhonePePayment` returned no merchant or transaction fields.
  - No existing test covered `createPayment` or the webhook.
- Changes/result:
  - **New models:** `AquaPreInvoice` and `AquaOfflinePaymentLink` (SHA-256
    token hash, document snapshot hash, one active link per document,
    customer binding, review flags, conversion state).
  - **Additive fields on existing models:**
    - `PaymentAttempt.source` (`ECOM` default or `CRM_OFFLINE`), plus
      `sourceKind`, `sourceId` and `paymentLinkId`. `checkoutSessionId` is
      required only for `ECOM`.
    - `AquaInvoice.sourcePreInvoiceId/No` (partial-unique).
    - `AquaQuotation.convertedToPreInvoice`.
    - `AquaEcomUser.alternatePhone`.
  - **Admin API:**
    - Pre-invoice create, list, get, edit and cancel.
    - Move a quotation to a pre-invoice (the quotation is kept, its link is
      revoked and its follow-ups stopped).
    - Create, regenerate, revoke and view links on both document kinds.
    - Permissions `preinvoices.read`, `preinvoices.manage` and
      `payments.link.manage`.
  - **Customer API** under `/v1/payments/offline/:token`:
    - Public summary with only the allowed fields, and an identical 404 for
      unknown, revoked, expired, outdated and unpayable links.
    - Rate limited.
    - Google-session customer binding: append-only address, alternate phone,
      a flag (never a merge) when the phone is on another account.
    - Initiate: amount from the database only, one initiate at a time,
      pending attempts reused, stock checked before payment.
    - Status, verified with PhonePe server-side.
  - **Verification:** the existing PhonePe webhook and admin reconcile route
    `CRM_OFFLINE` attempts to the new service.
    - Strict merchant, transaction, INR and paise checks.
    - Guarded steps: attempt paid, then link paid, then document paid, then
      one invoice through the existing `persistInvoice`, linked to the
      customer.
    - Duplicate payments, total changes after payment, short stock and
      refunds are each handled without a second invoice.
    - The storefront path (`finalize`) is unchanged.
  - **PhonePe service (additive):** optional `redirectUrl`; the verify result
    now also includes `merchantId`, `merchantTransactionId`,
    `gatewayTransactionId`, `paymentInstrumentType` and `code`.
  - **Refactors:** quotation `calculateTotals` moved unchanged to
    `src/services/quotation/quotationTotals.js`, now used by quotations and
    pre-invoices. New `assertInvoiceStock` export (read-only stock check).
  - **Existing route change:** `POST /v1/crm/quotations/:id/convert-to-invoice`
    returns 409 `QUOTATION_MOVED_TO_PRE_INVOICE` for a moved quotation.
- Files:
  - New: `src/models/crm/preInvoice.js`, `src/models/offlinePaymentLink.js`,
    `src/services/offlinePayments/{rules,sources,service,preInvoices,mongoStore,index}.js`,
    `src/services/quotation/quotationTotals.js`,
    `src/controllers/offlinePayments.js`, `src/routes/offlinePayments.js`,
    `src/routes/crm/preInvoice.js`, `src/docs/offlinePayments.js`,
    `test/offlinePayments.test.js`, `docs/OFFLINE_PAYMENT_LINKS.md`.
  - Modified: `app.js`, `src/models/paymentAttempt.js`,
    `src/models/crm/invoice.js`, `src/models/crm/quotation.js`,
    `src/models/user.js`, `src/services/gateways/phonepe.js`,
    `src/controllers/payments.js`, `src/controllers/crm/quotation.js`,
    `src/controllers/crm/invoice.js`, `src/constants/permissions.js`,
    `src/docs/routeGroups.js`, `swagger-autogen.js`, `swagger-output.json`,
    `.env.example`, `docs/COMMERCE_PLATFORM_API.md`, `docs/README.md`,
    `docs/PROJECT_MAP.md`.
- Validation:
  - `node --check` on every changed JS file: OK. Importing `app.js` without a
    database: OK.
  - `node --test test/offlinePayments.test.js`: 28/28 pass. These are service
    tests with an in-memory store and a fake PhonePe gateway, plus HTTP
    checks of the real routers for 401 and 404 without a database. They
    cover:
    - admin auth and the new permissions
    - invalid, expired and revoked links
    - the second user blocked
    - address and phone validation
    - amount and total tampering
    - concurrent initiate
    - duplicate webhooks and duplicate payments
    - pending, failed and refunded attempts
    - verification mismatches
    - stock blocking with retry
    - quotation move, second move blocked, link revoked on move
    - paying a pre-invoice and paying a quotation, through the same adapter
      interface
    - exactly one invoice per source
    - the invoice visible to the customer
    - `PaymentAttempt` schema: ECOM still requires a checkout session
    - the guarded quotation convert route
  - Full suite `node --test`: 367/368. The only failure is the existing
    `invoiceViews.test.js` test (recorded 2026-11-14).
  - `npm run swagger`: 15 operations added, none removed. Only
    convert-to-invoice and payment reconcile changed among existing
    operations. `test/routeGroups.test.js` passes.
  - Not run: anything against MongoDB or the real PhonePe API, the
    storefront webhook path end-to-end (static review only; `finalize` is
    unchanged), or any deploy.
- Limitations/follow-up:
  - PhonePe's status API can't report refunds; they're handled outside this
    flow.
  - Duplicate payments and total changes after payment are only flagged for
    admin action.
  - No CRM screens or `/pay/{token}` page yet: they belong to the CRM and
    AQUAKARTECOM repos, and the API contract is in the guide.
  - Rolling back while links are pending needs the steps in the guide.

## 2026-11-14

### Configuration moved to the encrypted aqua-env collection, managed from the CRM

- Request/problem: Move all environment variables into a MongoDB collection
  `aqua-env`, managed through the CRM; only the DB connection stays in the
  environment. Chosen: values encrypted (one extra bootstrap variable,
  `AQUA_ENV_ENCRYPTION_KEY`) and stored values win over `.env`.
- Changes/result:
  - Startup (`index.js`) connects MongoDB first, decrypts `aqua-env` into
    `process.env`, then dynamically imports the app and its modules, so
    existing `process.env.X` reads work unchanged. Logs key names only;
    undecryptable records keep their `.env` value; DB down → `.env` only.
    The server now waits for the DB connection before listening.
  - AES-256-GCM per value with the key name as AAD; reserved names
    (`DB_URL`, `AQUA_ENV_ENCRYPTION_KEY`, `PORT`, OS variables, `NODE_`/
    `NPM_`/`PM2_`/`DOPPLER_`/`LD_`/`DYLD_`) are refused and skipped.
  - CRM API `/v1/crm/env` (list/get with `settings.read`; PUT create or
    partial update and DELETE with `settings.manage`). Secrets masked, never
    returned in full; writes apply to `process.env` on that instance at once
    and return a `restartNote`; delete falls back to the `.env` value. Audit
    actions `settings.env.*` without values. New permissions are not in any
    role by default.
  - `npm run env:import` copies a `.env` file into `aqua-env` (dry run by
    default, `--apply`, `--overwrite`, `--file`); prints names only and
    verifies decryption after writing. `npm run mcp:grants` now loads
    `aqua-env` after connecting.
- Files: `index.js`, `app.js`, `package.json`, `.env.example`,
  `swagger-autogen.js`, `swagger-output.json`, `src/models/aquaEnv.js`,
  `src/services/aquaEnv.js`, `src/controllers/crm/aquaEnv.js`,
  `src/routes/crm/aquaEnv.js`, `src/docs/aquaEnv.js`,
  `src/docs/routeGroups.js`, `src/constants/permissions.js`,
  `src/scripts/aqua-env-import.js`, `src/scripts/mcp-grants.js`,
  `test/aquaEnv.test.js`, `docs/RUNTIME_CONFIG.md`, `docs/README.md`,
  `docs/PROJECT_MAP.md`.
- Validation:
  - `node --check` on every changed JS file: OK.
  - `node --test test/aquaEnv.test.js`: 7/7 pass (in-memory model fake).
  - `node --test` (full suite): 309/310; the only failure is the existing
    `invoiceViews.test.js` "builds separate admin and customer invoice
    destinations from one id".
  - `npm run swagger`: four `/v1/crm/env` operations under
    "CRM / Environment" with auth, body and error codes;
    `test/routeGroups.test.js` passes.
  - Importing `app.js` with an empty `DB_URL` succeeds.
  - ESLint on new files: only the repo-wide existing patterns
    (quotes vs Prettier, `.js` import extensions, `for` loops, `_id`,
    `console`).
  - Not run: `index.js` startup against a database, `env:import` against
    any database, any live CRM request.
- Limitations/follow-up: no encryption-key rotation; edits reach other
  instances only on restart, and startup-read settings (Cloudinary,
  WhatsApp, MCP, scheduler, `app.js` CORS/proxy) need a restart; seed
  scripts and `npm run role` still read only the server environment; the
  CRM screen lives in the CRM repo; `GOOGLE_APPLICATION_CREDENTIALS` file
  must still be mounted; the hard-coded WhatsApp key fallback in
  `src/utils/sendWhatsApp.js` was left as is (out of scope).

## 2026-11-13

### MCP for Codex: one-time image upload URLs, banner alt text, adminUrl, root resource metadata

- Request/problem: Codex loaded the Aquakart plugin's content skill, but no
  Aquakart MCP tools appeared.
  - **Production checked (read-only, no token, no registration).**
    - `POST /v1/mcp` → 401 with `WWW-Authenticate` `resource_metadata`.
    - `/.well-known/oauth-protected-resource/v1/mcp` and
      `/.well-known/oauth-authorization-server` are valid: S256 PKCE, `none`
      auth for public clients, refresh tokens and DCR.
    - The plugin's four scopes are all supported.
    - Only the root `/.well-known/oauth-protected-resource` returned 404.
  - **Codex side (local files only, secrets masked).** The plugin's
    `mcp.json` is valid per OpenAI's plugin docs (`streamable-http`, OAuth
    `client.mode: "dcr"`).
  - **Codex logs.** `~/.codex/logs_2.sqlite` showed no MCP connection,
    discovery, registration or token attempt for Aquakart, and
    `config.toml` has no enabled entry for the plugin.
  - **Root cause (host side).** The plugin's bundled MCP server was never
    connected or authenticated in Codex, so no tools were listed.
  - **Not confirmed.** The production server log, which would show
    registration attempts, wasn't available.
  - **Backend gaps against the request.**
    - Uploading a local image needed base64 in tool arguments (or a
      ChatGPT file param).
    - There was no banner alt text.
    - There was no admin link for drafts.
- Changes/result:
  - **New tools.**
    - `aquakart_create_image_upload` (scope `media:upload`) returns a
      one-time `uploadUrl`. The 32-byte base64url token is the credential;
      only its SHA-256 is stored in the new `AquaMcpUpload` model.
    - It is tied to the staff member and client, expires after
      `MCP_UPLOAD_URL_TTL_SECONDS` (default 600), and accepts one
      successful upload.
    - `aquakart_get_image_upload` returns the status and `mediaId`, visible
      only to the creating staff member. It reports expired URLs and the
      last error.
  - **New route.** `PUT /v1/mcp/uploads/:token` takes raw bytes with no
    bearer, so the shell never sees the OAuth token.
    - Type is checked from the bytes (JPG/PNG/WebP), with the existing 5 MB
      cap, a 30 requests / 15 min per-IP limit, and the existing de-duplicated
      Cloudinary store.
    - A rejected file or a storage failure keeps the URL usable.
    - Statuses: 201, 400, 404, 409, 413, 415 and 500.
    - Logs `mcp.upload.completed` / `mcp.upload.failed` without the token.
  - **Shared upload code.** `aquakart_upload_image` and the upload URL now
    share one `saveImage` path. `AquaMcpMedia.source` gains `upload-url`.
  - **Banner alt text.** Optional `titleImageAlt` on the blog model (max
    200 characters, no migration). Accepted on create/update, set by
    `altText` on `aquakart_attach_image`, and returned by `aquakart_get_blog`.
    `aquakart_attach_image` also returns `titleImageAlt` and `logoApplied`.
  - **adminUrl.** Every blog result carries `adminUrl` from the optional
    `MCP_ADMIN_BLOG_URL` template (must be https and contain `{id}`).
    Otherwise it is `null`, never guessed; the user chose to leave it unset.
  - **Root resource metadata.** `/.well-known/oauth-protected-resource`
    now serves the same document as the path-suffixed one.
  - **Unchanged.** No change to OAuth issuance, token validation,
    resource/audience checks, scopes or production settings. Creating stays
    draft-only, and publishing remains `aquakart_publish_blog`.
  - **Docs.**
    - `docs/MCP_BLOG_PUBLISHING.md` adds the Codex connection steps, the
      corrected plugin `mcp.json`, the banner workflow and the branding rule
      (use `applyBrandLogo`; the server composites the stored logo file and
      doesn't inspect images).
    - Swagger documents the upload route and the root metadata.
    - `.env.example` adds `MCP_UPLOAD_URL_TTL_SECONDS` and
      `MCP_ADMIN_BLOG_URL`.
- Files: `src/routes/mcp.js`, `src/services/mcp/blogTools.js`,
  `src/services/mcp/server.js`, `src/services/mcp/store.js`,
  `src/services/mcp/config.js`, `src/models/mcp/mcpUpload.js` (new),
  `src/models/mcp/mcpMedia.js`, `src/models/blog.js`,
  `src/validators/mcp/blog.js`, `src/docs/mcp.js`, `swagger-output.json`,
  `.env.example`, `docs/MCP_BLOG_PUBLISHING.md`, `test/mcpServer.test.js`,
  `test/mcpBlogTools.test.js`, `test/support/mcpFakes.js`,
  `docs/CHANGELOG.md`.
- Validation:
  - `node --check` passed.
  - New in-process end-to-end test in `test/mcpServer.test.js` over real
    HTTP and the SDK transport, with in-memory stores and a fake Cloudinary:
    - unauthenticated initialize → 401 challenge
    - protected-resource metadata (path and root) → AS metadata
    - DCR for a public loopback client
    - `/authorize` with staff consent → PKCE token exchange → refresh
    - initialize (protocol 2025-06-18) → tools/list
    - upload URL: a non-image is refused with 415, a PNG is stored with 201,
      reuse gets 409, an unknown token 404
    - status → `mediaId`
    - draft create, and a retry with the same `idempotencyKey` is replayed
      with no duplicate
    - attach with `applyBrandLogo` and alt text
    - `aquakart_get_blog` read-back of slug, summary, meta description,
      keywords, alt text and banner id
    - nothing published
  - New unit tests in `test/mcpBlogTools.test.js`: single use, expiry,
    owner-only status, type/size/empty checks, de-duplication, the
    `adminUrl` template (https only) and alt-text round-trip.
  - MCP suites pass (`mcpServer` 4/4, `mcpBlogTools` 15/15, the rest
    unchanged).
  - Full `node --test`: 302/303. The failure is the pre-existing
    `test/invoiceViews.test.js`.
  - `npm run swagger` succeeded; `test/routeGroups.test.js` passed.
  - Not run:
    - no live Codex sign-in
    - no request to the production MCP beyond the read-only probes above
    - no deploy
- Limitations/follow-up:
  - **Deploy needed.** The upload tools and alt text need a deploy before
    Codex can use them.
  - **Connect in Codex.** The user still has to connect/authenticate
    Aquakart in Codex (steps in `docs/MCP_BLOG_PUBLISHING.md`, "Codex").
  - **Storefront.** It must render `titleImageAlt` for the alt text to
    reach the page.
  - **Proxy logs.** A reverse proxy that logs full URLs would record live
    upload tokens (short-lived, single use).
  - **Plugin files.** The cached plugin copy under `~/.codex` was not
    edited (remote sync would overwrite it). Update the plugin source with
    the documented `mcp.json` and skill text.

## 2026-11-12

### Legacy order routes: login, ownership, server-side prices, PhonePe amount check

- Request/problem: The 2026-11-10 code scan (verified against source), with
  the user's choices: secure the legacy routes in place, make
  `GET /order/:id` owner-or-admin, and let customers cancel or change
  delivery details.
  - **`PUT /v1/order/user/:id`.** It passed `req.body` straight to
    `findByIdAndUpdate` with no ownership check. Any logged-in customer could
    set `paymentStatus: "Paid"` or `totalAmount` on any order.
  - **`GET /v1/order/:id`.** It had no login.
  - **`GET /v1/orders/user/:id` and `/v1/order/transaction-id/:id`.** They
    did not check ownership.
  - **`POST /v1/order/cod`.** It had no login and trusted the user, prices
    and total from the body.
  - **`POST /v1/order/pay`.** It had no login and charged PhonePe the
    client's `totalAmount`.
  - **`POST /v1/phonepe-verify/:id`.**
    - It marked any PAYMENT_SUCCESS as Paid without comparing amounts.
    - It marked PENDING as Failed.
    - It re-sent the confirmation on every call, even for failures.
    - It saved an `orderType` outside the schema enum.
- Changes/result:
  - **Already committed in `db8c049` (2026-11-10), untested until now.**
    - Route auth in `src/routes/orders.js`: `isLoggedIn` on cod/pay,
      `customerOrAdmin` on `GET /order/:id`, `updateOwnOrder` on the
      customer PUT.
    - `customerOrAdmin` and a shared `adminRejection` in
      `src/middleware/user.js` (`checkAdmin` behaviour unchanged).
    - In `src/controllers/order.js`: ownership checks; `updateOwnOrder`
      (allowlist, status-conditional update); `legacyOrderFields`, which
      prices via `buildCheckout`, sets server statuses and doesn't apply
      coupons; COD from the token user, with 4xx for cart errors and no
      `error.message` in 500s.
  - **New today (`src/controllers/phonepeGateway.js`).**
    - `payPhonepe`: uses the token user (403 on a mismatch). Validates and
      de-duplicates `transactionId` (400/409). Builds the order with
      `legacyOrderFields` and sends PhonePe the server total in paise. No
      more request-body logging and no `error.message` in responses.
    - `handlePhoneOrderCheck`: validates the id (400) and finds the order
      first (404). Returns a Paid order unchanged without calling PhonePe.
      `paymentStatusFor` gives Paid only on an exact amount match, Pending
      for pending, Failed for error/declined, and leaves unknown codes
      unchanged (400).
    - Updates are conditional on not already Paid, the confirmation is
      sent only on the transition to Paid, and the `orderType` value is
      valid.
  - **Docs.** `docs/COMMERCE_PLATFORM_API.md` documents the new rules.
- Files: `src/controllers/phonepeGateway.js`, `test/legacyOrders.test.js`
  (new), `swagger-output.json` (pay/verify responses), `docs/COMMERCE_PLATFORM_API.md`,
  `docs/CHANGELOG.md`; earlier in `db8c049`: `src/routes/orders.js`,
  `src/controllers/order.js`, `src/middleware/user.js`.
- Validation:
  - `node --check` passed.
  - `node --test test/legacyOrders.test.js`: 7/7 passed. Models, PhonePe
    (axios), WhatsApp and the CRM notification store were mocked; no
    network or database. Coverage:
    - 401/403/404 and ownership on reads and updates
    - the update allowlist, including a `$where` key dropped from
      `shippingAddress`
    - cancelling, and 409 once the order has moved on
    - COD and pay totals from catalogue prices (24999 discount price + 350
      delivery), and the PhonePe payload amount in paise
    - verify: amount mismatch → Processing, exact match → Paid, a Paid
      order is not re-checked
  - Full `node --test`: 291/292. The failure is the pre-existing
    `test/invoiceViews.test.js`.
  - `npm run swagger` succeeded (output Prettier-formatted to the committed
    style).
  - Not run: no live request, no payment, no message.
- Limitations/follow-up:
  - **Possible breaking changes for the storefront (separate repo).**
    - It must send the customer token on `/order/cod`, `/order/pay` and
      `/order/:id`.
    - Totals and coupon discounts it computed itself are now ignored on
      these routes.
    - `/order/pay` rejects a reused or malformed `transactionId`.
    - These are confirmed in the backend only, not against the storefront.
  - **Quantity limit.** `buildCheckout` limits quantity to 1–5 per product
    and checks stock, as the new checkout does.
  - **Still open from the scan.** The GET-based product delete, the 50 MB
    body limit, pagination, a durable media-cleanup queue, and the
    hardcoded fallback WhatsApp key in `src/utils/sendWhatsApp.js` (rotate
    it).

### GSTIN lookup: switched provider from Masters India to GSTIN API (gstinapi.in)

- Request/problem: Masters India has no free API tier (manual web search
  only; API by sales quote). The user chose gstinapi.in: `GET /v1/gstin/{gstin}`
  with header `x-api-key`. It has 75 free credits, one credit per real
  lookup, and a free sandbox GSTIN `00AAAAA0000A1ZT`. The contract was
  taken from https://gstinapi.in/openapi.json.
- Changes/result:
  - **New provider in `src/services/gstinLookup.js`.**
    - Calls `{GSTINAPI_BASE_URL|https://www.gstinapi.in}/v1/gstin/:gstin`
      with `x-api-key` from `GSTINAPI_KEY`. There is no OAuth token step
      any more.
    - The record is mapped to the same CRM shape: `legalName`,
      `tradeName`, `status`, `constitution`, `taxpayerType`,
      `registeredOn`, `cancelledOn`, `address`, `state`, `pincode`,
      `source` (now `gstinapi`), `fetchedAt` and `cached`.
    - New fields: `stateCode`, `creditsRemaining`, and `test` for the
      sandbox.
    - The address is built from the provider's `address_details`, falling
      back to its one-line `address` plus the pincode.
    - `registeredOn` and `cancelledOn` are now ISO dates (`2017-07-01`)
      instead of Masters India's `dd/mm/yyyy`.
  - **Provider errors mapped to our codes.** 400 → `GSTIN_INVALID` 400;
    404 → `GSTIN_NOT_FOUND` 404 (cached 1 h); 401/403 →
    `GSTIN_PROVIDER_AUTH` 502; 402 → `GSTIN_PROVIDER_NO_CREDITS` 502 (new);
    429 → `GSTIN_PROVIDER_RATE_LIMITED` 429 (new); others →
    `GSTIN_PROVIDER_ERROR` 502. Timeouts and network failures are
    unchanged (504/502).
  - **Validation.** The sandbox GSTIN is accepted even though its check
    digit isn't a real one; all others still need a valid check digit.
  - **Unchanged.** The route, the controller and the 24 h result cache.
  - **Config and docs.** `.env.example` now has `GSTINAPI_KEY` and
    optional `GSTINAPI_BASE_URL` (the `MASTERS_INDIA_*` variables were
    removed). The Swagger contract and `docs/PROJECT_MAP.md` are updated.
- Files: `src/services/gstinLookup.js`, `test/gstinLookup.test.js`
  (rewritten for the new provider), `src/docs/gstinLookup.js`,
  `swagger-output.json`, `.env.example`, `docs/PROJECT_MAP.md`,
  `docs/CHANGELOG.md`.
- Validation:
  - `node --test test/gstinLookup.test.js`: 11/11 passed with a fake
    provider (no network). Coverage: request URL and header, record
    mapping, the key never appearing in results, caching, the sandbox,
    every provider status, the not-found TTL, timeouts and address
    formatting.
  - `npm run swagger` succeeded (the operation lists
    200/400/401/403/404/429/500/502/503/504).
  - Full `node --test`: 291/292. The failure is the pre-existing
    `test/invoiceViews.test.js`.
  - Local check script without a key → 503 `GSTIN_LOOKUP_DISABLED` and no
    provider call.
  - Not yet verified live: waiting for the user to put `GSTINAPI_KEY` in
    the local `.env`.
- Limitations/follow-up:
  - **Set the key on the server too.** Production needs `GSTINAPI_KEY` and
    the deployed `MASTERS_INDIA_*` values can be removed.
  - **CRM display.** If the CRM shows `registeredOn`, it now receives an
    ISO date.
  - **Cache.** It is in memory per process and is lost on restart.

### GSTIN lookup: API key setting renamed to GST_ENABLE_KEY

- Request/problem: The user keeps the gstinapi.in key in `.env` as
  `GST_ENABLE_KEY` and asked the code to use that name instead of
  `GSTINAPI_KEY` (from the entry above).
- Changes/result:
  - `src/services/gstinLookup.js` reads `GST_ENABLE_KEY`; the
    `GSTINAPI_KEY` name is no longer used.
  - `GSTINAPI_BASE_URL` and `GSTIN_LOOKUP_TIMEOUT_MS` are unchanged.
- Files: `src/services/gstinLookup.js`, `test/gstinLookup.test.js`,
  `src/docs/gstinLookup.js`, `swagger-output.json`, `.env.example`,
  `docs/PROJECT_MAP.md`, `docs/CHANGELOG.md`.
- Validation:
  - `node --test test/gstinLookup.test.js`: 11/11 passed.
  - `npm run swagger` succeeded.
  - **Live local check.** A scratchpad script loaded the real `.env` (key
    never printed) and called `lookupGstin`:
    - Sandbox `00AAAAA0000A1ZT` → 200 with `test: true`.
    - `36AJOPH6387A1Z2` → 200 in under 2 s with legal name, trade name
      AQUAKART, Active status, the Telangana address, and pincode 500048.
    - Provider credits went 24 → 23.
  - The local server and the CRM route were not started; the service
    function was called directly.
- Limitations/follow-up:
  - **Set the key on the server.** Production needs `GST_ENABLE_KEY` and a
    restart.
  - **Remove the old settings.** The `MASTERS_INDIA_*` values can be
    deleted.
  - **Constitution is blank.** It is only filled by the provider's
    `?include=profile` lookup, which the backend doesn't request.

## 2026-11-11

### CRM GSTIN lookup via Masters India (GST portal record)

- Request/problem: The CRM invoice form should fetch GST details from the
  government GST portal when a GSTIN is typed. The portal has no open API (its
  public search needs a captcha); machine access goes through a licensed GSP.
  The user chose Masters India.
- Changes/result: New staff-only `GET /v1/crm/admin/gstin/:gstin`
  (`userAuth.checkAdmin`, read-only). It validates format + check digit (400
  `GSTIN_INVALID`), logs in to Masters India
  (`POST https://commonapi.mastersindia.co/oauth/access_token`, token cached
  until a minute before `expires_in`, one refresh on 401/403), calls
  `GET /commonapis/searchgstin?gstin=` and returns `{ success, data }` with
  `legalName`, `tradeName`, `status`, `constitution`, `taxpayerType`,
  `registeredOn`, `cancelledOn`, one-line principal `address`, `state`,
  `pincode`, `source`, `fetchedAt`, `cached`. Errors: 404 `GSTIN_NOT_FOUND`,
  502 `GSTIN_PROVIDER_AUTH`/`GSTIN_PROVIDER_ERROR`/`GSTIN_PROVIDER_UNREACHABLE`,
  503 `GSTIN_LOOKUP_DISABLED` (credentials not set; no provider call), 504
  `GSTIN_PROVIDER_TIMEOUT`. Results cached in memory 24 h (not-found 1 h, max 500) because lookups are billed. Credentials are read from env only and never
  logged or returned.
- Files: `src/services/gstinLookup.js` (new), `src/controllers/crm/gstinLookup.js`
  (new), `src/routes/crm/invoice.js`, `src/docs/gstinLookup.js` (new),
  `swagger-autogen.js`, `swagger-output.json`, `.env.example`
  (`MASTERS_INDIA_USERNAME`, `MASTERS_INDIA_PASSWORD`, `MASTERS_INDIA_CLIENT_ID`,
  `MASTERS_INDIA_CLIENT_SECRET`, optional `MASTERS_INDIA_BASE_URL`,
  `GSTIN_LOOKUP_TIMEOUT_MS`), `test/gstinLookup.test.js` (new),
  `docs/PROJECT_MAP.md`.
- Validation: `node --check` on changed JS files passed;
  `node --test test/gstinLookup.test.js` 11/11 passed (fake provider; no real
  Masters India calls); full `node --test` 284/285 — the one failure,
  `test/invoiceViews.test.js` "builds separate admin and customer invoice
  destinations from one id", also fails without the new test file and passes
  when run alone (pre-existing, unrelated); `npm run swagger` succeeded and the
  operation shows summary, tag `CRM / Invoices` and 200/400/401/403/404/500/
  502/503/504; `test/routeGroups.test.js` passed. `swagger-output.json` was
  re-formatted with Prettier to match the committed style (diff is additions
  for this route only).
- Limitations/follow-up: Not verified live: needs a Masters India account and
  the four env vars on the server, then a deploy. The provider's error-body
  shape is undocumented, so "not found" is detected from HTTP 404 or the
  message text. The in-memory cache is per process and resets on restart.

## 2026-11-10

### Agent tooling: project-memory map, CLAUDE.md and Stop hook

- Request/problem: Set up the `project-memory` workflow (component map, plan scope,
  Stop hook) without creating a second change log next to this one.
- Changes/result: Added `CLAUDE.md`, which imports `AGENTS.md` and points to this
  log and `docs/PROJECT_MAP.md`. Added `.claude/map.md`, a generated component map
  with component purposes and 7 problem-routing rows; file-level descriptions are
  still `TODO`. Added `.claude/hooks/` (`build_map.py`, `review_changes.py`,
  `check_memory.py`). `check_memory.py` was changed so its change-log check reads
  `docs/CHANGELOG.md` instead of `.claude/changes.md`. Registered a Stop hook in
  `.claude/settings.json`. No application code changed.
- Files: `CLAUDE.md`, `.claude/map.md`, `.claude/settings.json`,
  `.claude/hooks/build_map.py`, `.claude/hooks/review_changes.py`,
  `.claude/hooks/check_memory.py`, `docs/CHANGELOG.md`.
- Validation: `python .claude/hooks/build_map.py .` regenerated the map
  (30 components, 305 files). The Stop hook was dry-run locally with an empty payload.
  The application test suite was not run because only tooling and docs changed.
- Limitations/follow-up: Re-running the skill's `init_memory.py` overwrites
  `.claude/hooks/check_memory.py` and undoes the `docs/CHANGELOG.md` change. 305
  file descriptions in `.claude/map.md` are still `TODO` and get filled in as files
  are touched. The hook needs `python` on PATH.

### Catalog CRUD: JSON errors for large uploads, image checks, safe Cloudinary cleanup

- Request/problem: Phase 1 of the CRUD fix plan (`.claude/plan.md`):
  category update failed on large images, and Cloudinary images leaked or
  could be deleted while still in use. The live CRM error was not replayed
  against production. These causes were found in the code:
  - **No JSON error handler.** A multipart file over the multer limit
    returned an HTML 500, and a body over 50 MB or malformed JSON returned an
    Express HTML 413/400. The CRM expects `{ success, message }`.
  - **No image checks.** Base64 images of any size or content went straight
    to Cloudinary. Failures came back as a 500 that included Cloudinary's
    raw error message.
  - **Unsafe deletes.** The category update deleted removed photos even when
    another record used them.
  - **Product media deletes failed silently.** `deleteMedia` called
    `destroy` with `resource_type: "auto"`. The Cloudinary SDK puts this
    straight into the URL (`/auto/destroy`), and per Cloudinary's API
    destroy takes image, video or raw. The failure was caught and only
    logged.
  - **Product delete order.** Product delete removed media before the
    database delete.
  - **Orphaned uploads.** Product create/update and subcategory create/update
    didn't remove new uploads when the write failed. Subcategory and
    category deletes and subcategory photo replacement left images in
    Cloudinary.
  - **Internal errors exposed.** Category/subcategory 500s returned
    `error.message`.
  - **Duplicate titles.** Duplicate category/subcategory titles were allowed
    through the CRM routes, though the MCP tools already refused them.
- Changes/result:
  - **New `src/middleware/jsonErrors.js`, mounted last in `app.js`.** It
    returns a JSON 413 for oversized bodies and multer size limits, a JSON
    400 for malformed JSON, and otherwise a 4xx/500 with a generic message
    and no stack trace.
  - **Image checks in `src/utils/catalogPhotos.js`.**
    - `assertImageDataUri` and `assertImageBuffer` check that the content
      really is a JPEG, PNG, WebP, GIF, AVIF, HEIC, BMP or TIFF, by magic
      bytes. A mislabelled real image is still accepted. SVG is refused.
    - Size limit is `CATALOG_MAX_IMAGE_BYTES` (default 10 MB). Over the limit
      returns 413, a non-image returns 400.
    - Every image is checked before any is uploaded.
  - **Cleanup helpers in `src/utils/catalogPhotos.js`.**
    - `scheduleMediaCleanup` runs after the response. It skips any public id
      or URL still used by a category, subcategory, product (photos/arPhotos)
      or blog (titleImages/photos).
    - It takes the resource type from the URL, skips external URLs and
      made-up ids, retries once, and then logs the failure.
    - `scheduleUploadCleanup` removes a failed request's new uploads.
    - `resolveCatalogPhotos` now records its uploads.
  - **Category and subcategory.**
    - Duplicate titles return 409 (case-insensitive, trimmed; subcategories
      global, matching MCP and `/subcategory-title/:title`). Only a changed
      title is checked.
    - New uploads are removed if the write fails.
    - Replaced and deleted photos are cleaned up when nothing else uses them.
      Subcategory replacements used to stay in Cloudinary.
    - Subcategory update accepts `clearPhotos: true`; combined with a
      non-empty `photos` it returns 400. An omitted list or `photos: []`
      still keeps the current photos (CRM contract unchanged).
    - Create/update/delete 500s return a generic message.
    - The category update returns 404 if the record disappears during the
      update.
  - **Product.**
    - Photo data URIs and files are checked. AR files are not.
    - New uploads are removed when validation, the taxonomy check or the
      write fails.
    - A product deleted during an update returns 404 instead of a 500.
    - Media is deleted only after the database delete or update, with the
      correct resource type and the reference check.
    - The broken `deleteMedia` was removed.
  - **Swagger.** It documents 409/413, `clearPhotos`, the image rules and the
    cleanup behaviour.
- Files: `app.js`, `src/middleware/jsonErrors.js` (new),
  `src/utils/catalogPhotos.js`, `src/controllers/category.js`,
  `src/controllers/sub-category.js`, `src/controllers/product.js`,
  `src/docs/categories.js`, `swagger-output.json` (regenerated; it also picks
  up the uncommitted storefront docs already in the working tree),
  `test/catalogMedia.test.js` (new), `test/catalogCrmContract.test.js` and
  `test/subcategoryRoutes.test.js` (mock `exists()`, await cleanup),
  `docs/PROJECT_MAP.md`, `docs/CHANGELOG.md`, `.claude/map.md`,
  `.claude/plan.md`.
- Validation:
  - `node --check` passed on every changed JS file.
  - Focused tests:
    `node --test test/catalogMedia.test.js test/catalogCrmContract.test.js
test/subcategoryRoutes.test.js test/productReferences.test.js
test/mcpCatalogTools.test.js test/mcpTaxonomySeo.test.js` passed
    45/45. These are unit/route tests with models and Cloudinary mocked,
    including a real 10 MB+ multipart upload against the category route.
  - Full `node --test`: 262/263 passed. The failure is the pre-existing
    `test/invoiceViews.test.js` test ("builds separate admin and customer
    invoice destinations from one id").
  - `npm run swagger` succeeded. The category/subcategory add/update
    operations list 409 and 413 under Categories/Subcategories.
  - ESLint:
    - Fixed the `no-use-before-define` and `import/no-named-as-default`
      errors it reported on the new code.
    - The remaining errors are rules that already fail repo-wide (quotes,
      curly, operator-linebreak) and the 4 `no-unused-vars` that were
      already in `app.js`.
  - Not run:
    - The new tests were not run against the old code, because the new
      helpers they import don't exist there.
    - No live, production or Cloudinary requests were made.
    - Not deployed.
- Limitations/follow-up:
  - **Possible new rejections.**
    - Images over 10 MB, and non-images, are now refused before upload.
    - The duplicate-title 409 could block a CRM create if production already
      holds a duplicate title.
    - The 413/400 bodies are now JSON instead of HTML.
  - **Route not changed.** `src/routes/product.js` still answers multer size
    errors with its own 400 (it was not in scope).
  - **Cleanup limits.**
    - Cleanup has one retry and no persistent queue.
    - Each removed image costs up to 4 `exists` queries, run after the
      response.
  - **Not covered.**
    - The MCP tools keep their own media logic.
    - Remote image URLs are still fetched by Cloudinary, not by this server.
  - **Undocumented env var.** `CATALOG_MAX_IMAGE_BYTES` is not yet listed in
    `.env.example`.
  - **Later phases.** Phases 2–5 (security, orders/payments, dead code,
    performance) are listed in `.claude/plan.md` and are not started.

### Agent tooling: removed the project-memory setup

- Request/problem: The user asked to remove the project-memory skill setup
  from this repo.
- Changes/result:
  - Deleted `CLAUDE.md`, `.claude/map.md`, `.claude/plan.md`,
    `.claude/hooks/` and `.claude/settings.json`. That file only registered
    the Stop hook, so the Stop hook is gone too.
  - Kept `.claude/settings.local.json`, which existed before the setup.
  - None of the deleted files were committed.
  - `AGENTS.md`, `docs/PROJECT_MAP.md` and this log stay the source of
    truth. The two entries above that mention `.claude/plan.md` and
    `.claude/map.md` now refer to deleted files.
- Open follow-ups from the deleted plan (not started):
  - **Phase 2, security.** Each needs proof that no consumer still calls
    it before it is removed or locked down:
    - `POST /v1` echoes and logs any body (`app.js`)
    - `POST /v1/notify/send-whatsappp` sends WhatsApp messages without
      auth (`app.js`)
    - `GET /v1/product-delete/:id` and `GET /v1/notify/send-whatsapp/:no`
      do writes through GET
    - `POST /v1/order/cod`, `POST /v1/order/pay`,
      `POST /v1/phonepe-verify/:id` and `GET /v1/order/:id` have no auth
      (`src/routes/orders.js`)
    - the 50 MB JSON body limit
    - rate limits are applied unevenly
  - **Phase 3, orders/payments.** Orders can be edited through three
    routes, and the legacy PhonePe flow sits next to `/v1/checkout`.
  - **Phase 4, dead code.**
    - `src/routes/crm/category.js` is imported but not mounted, and broken
    - `src/routes/crm/product.js` and `src/routes/crm/subCategory.js` are
      empty
    - `GET /blog/:title` can't be reached
    - `router.get("invoice-status")` has no leading slash
    - `app.js` has unused `AdminCategoryRoutes`, `upload`, `BASE` and `KEY`
    - `escapeRegex` is duplicated 8 times
  - **Phase 5, performance.** Use `.lean()` and pagination for unbounded
    lists (`/allcategories`, `/all-products`, `relatedProducts`).
  - **Also open.** The `checkAdmin` and `requirePermission` auth models are
    mixed, and title uniqueness is only enforced in the application (no
    unique index).
- Files: `CLAUDE.md`, `.claude/map.md`, `.claude/plan.md`,
  `.claude/hooks/`, `.claude/settings.json` (all deleted),
  `docs/CHANGELOG.md`.
- Validation: `ls .claude` shows only `settings.local.json`; `git status`
  shows no `CLAUDE.md` or `.claude/` changes. No code changed and no tests
  were needed.
- Limitations/follow-up: The skill itself is still installed in the user's
  Claude account (synced skills); only this repo's setup was removed.

### Category image upload: classified errors (400/413/502/500) and multipart keepPhotos

- Request/problem:
  - **Report.** `PUT /v1/category-update/:id` failed in the CRM for a valid
    1254x1254 PNG of about 2 MiB, sent as a base64 data URI.
  - **Local reproduction.** Real `express.json` (50mb), the real category
    route, image checks and error handler; models and Cloudinary mocked.
    - Generated PNGs at 1254x1254, with and without tEXt/pHYs/iTXt
      metadata. The fixtures were 3.8 MiB, which is larger than reported.
    - Both passed `assertImageDataUri` and were uploaded once, with the data
      URI intact. Both were saved after the kept existing photo and
      returned 200 in about 150 ms.
    - **The backend code path does not fail for this image.**
  - **Confirmed defect.** A Cloudinary rejection or timeout reached the CRM
    as a generic `500 "Something went wrong"`. The SDK rejects with a plain
    `{ message, http_code }` object, not an Error, so it fell through to the
    generic 500. The Cloudinary reason was only in the server log, which
    made the production failure undiagnosable from the CRM.
  - **Root cause in production: not confirmed.** It is one of two:
    - Cloudinary rejected the upload or timed out (a JSON 500 before this
      change).
    - A proxy or hosting body-size limit in front of `api.aquakart.co.in`
      blocked the roughly 2.8 MB JSON body before Express (HTML 413 or a
      network/CORS error). No proxy config is in this repo.
  - **Also found.** Multipart updates replaced the whole photo list, so
    multipart could not add a photo while keeping the others.
- Changes/result:
  - **Classified upload errors (`src/utils/catalogPhotos.js`).**
    - `uploadToCloudinary` and `cloudinaryUploadError` classify upload
      failures. Cloudinary 400 "too large" → **413**
      `IMAGE_TOO_LARGE_FOR_CLOUDINARY`. Cloudinary invalid image → **400**
      `IMAGE_REJECTED_BY_CLOUDINARY`. Timeouts → **502**
      `CLOUDINARY_TIMEOUT`. Anything else → **502**
      `CLOUDINARY_UPLOAD_FAILED`.
    - 502 responses don't include Cloudinary's raw text (signature
      messages stay in the log).
    - A structured, token-free log line records folder, `photoIndex`,
      `http_code` and the message.
  - **One error response shape.** `sendCatalogError` returns
    `{ success: false, message, code, stage, photoIndex? }`.
    - Stages are request, validation, cloudinary_upload, database and
      server.
    - Mongo/Mongoose failures → 500 `DATABASE_ERROR`; ValidationError → 400
      `VALIDATION_FAILED`.
    - Category and subcategory create/update/delete use it.
    - `photoInputError` and `photoTooLargeError` carry `INVALID_PHOTO` and
      `IMAGE_TOO_LARGE`. `src/middleware/jsonErrors.js` adds
      `REQUEST_TOO_LARGE`, `FILE_TOO_LARGE`, `INVALID_JSON`,
      `INVALID_UPLOAD` and `SERVER_ERROR`.
  - **Multipart category update: optional `keepPhotos`.** A JSON array of
    existing `{ id, secure_url }` objects, kept in order, with the uploaded
    files added after them. This lets the CRM upload multipart files
    instead of base64 JSON. Without `keepPhotos` the old replace behaviour
    is unchanged.
  - **Upload limits.** Multipart uploads are limited to 10 files
    (`upload.array("photos", 10)`). A failing file's `photoIndex` counts
    after the kept photos.
  - **Existing references are preserved.** On any failure nothing is
    written, existing photos are untouched, and only this request's new
    uploads are removed.
  - **Swagger.** `CategoryError` documents `code`, `stage` and
    `photoIndex`; add/update list 502; update lists `keepPhotos`.
- Files: `src/utils/catalogPhotos.js`, `src/controllers/category.js`,
  `src/controllers/sub-category.js`, `src/routes/category.js`,
  `src/middleware/jsonErrors.js`, `src/docs/categories.js`,
  `swagger-output.json`, `test/categoryImageUpload.test.js` (new),
  `test/catalogMedia.test.js` (expects `code`/`stage` on the 400 body),
  `docs/PROJECT_MAP.md`, `docs/CHANGELOG.md`.
- Validation:
  - Reproduction script (scratchpad, not committed), run before the fix:
    PNG with and without metadata → 200. Simulated Cloudinary size
    rejection and timeout → generic 500.
  - `node --test test/categoryImageUpload.test.js`: 11/11 passed. Coverage:
    - a 1.5–2.6 MiB 1254x1254 PNG, with and without metadata, as a JSON
      data URI
    - JPEG and WebP data URIs
    - multipart PNG, JPEG and WebP with `keepPhotos`
    - four Cloudinary rejection shapes, plus a multipart upload failure
    - a database failure, and validation failures with codes
  - Catalog/MCP focused suites pass.
  - Full `node --test`: 273/274. The failure is the pre-existing
    `test/invoiceViews.test.js`.
  - `npm run swagger` succeeded.
  - Not run: no request to production, Cloudinary or MongoDB.
- Limitations/follow-up:
  - **Find the production cause.** Get the CRM's status code and
    content-type for the failing request, or the server log line
    `Error updating category:` / `Cloudinary upload failed`. An HTML 413 or
    a CORS error points to a proxy limit; a JSON response now names the
    stage.
  - **CRM change needed.** The CRM (separate repo) must send multipart with
    `keepPhotos` to stop embedding base64.
  - **Product uploads are unchanged.** They already returned 502 with
    Cloudinary's message.
  - **Paused work.** The order security work for the 2026-11-10 scan is
    paused and uncommitted: route auth, ownership checks and
    `updateOwnOrder` are in `src/routes/orders.js`,
    `src/controllers/order.js` and `src/middleware/user.js`. The legacy
    PhonePe pay/verify changes and its tests are not done yet.
  - **Leaked key.** `src/utils/sendWhatsApp.js` contains a hardcoded
    fallback WhatsApp API key. It needs rotation and removal (not changed
    here).

## 2026-11-09

### Storefront AI: filters by water problem, products up front, one-reply questionnaire

- Request/problem: questions like "I see a lot of mud in the water" or about
  iron filters should get the right filter, with products shown cleanly and up
  front. Missing details should be gathered in one questionnaire the customer
  answers in a single reply.
- Changes/result:
  - Filters (category or title with "filter"/"sandfilter", softeners excluded)
    are grouped by problem. Titles with sand/sediment/silt/mud go to the mud,
    sand, silt or cloudy water group; titles with iron go to the iron (orange or
    brown stains, metallic taste or smell) group. Catalogue lines show
    automatic or manual backwash when the title or description says so, plus
    the problem. A "Filters by the water problem they solve" list is added to
    the prompt. Live lineup (read-only MCP listing): mud group: Kent
    Sandfilter, kent Automatic Sandfilter 100L; iron group: Kent Iron Filter.
  - Filter rule: sand filter first, then the iron filter, if the water has
    both. The filter goes before a softener on hard water. Filters are
    installed at the borewell outlet or before the overhead tank. The
    assistant suggests a water test and a site visit.
  - Answer layout: one line naming the problem, then the recommended products
    one line each (bold exact name, what it does, automatic or manual, what it
    suits), then at most three short bullets, then the questionnaire.
  - Questionnaire: every missing detail is asked at once in one numbered block
    with inline options (water source, home and bathrooms, what you see,
    install spot), with a one-message reply example. This replaces the earlier
    one-question-at-a-time rule for unclear softener home types. When the
    problem is already clear, the best-fitting products are still shown first.
- Files: `src/services/aiCatalogue.js`, `test/aiCatalogue.test.js`,
  `docs/CHANGELOG.md`.
- Validation: `node --check src/services/aiCatalogue.js` passed;
  `node --test test/aiCatalogue.test.js` 6/6 passed;
  `node --test test/gemini.test.js test/aiQuota.test.js` 13/13 passed. No live
  chat was run.
- Limitations/follow-up: the layout and questionnaire are prompt rules, not a
  structured response, so the storefront renders them as normal text. Guest
  replies are capped at 600 output tokens, so long answers may be cut. The
  "Softener-&-Sand-Filter-Combos" category has no products, so combos are
  described as a sand filter plus a softener rather than shown as one product.

### Storefront AI: frontend contract for product cards and the questionnaire

- Request/problem: write down what the storefront must do with the AI answer
  (the frontend handshake).
- Changes/result:
  - New guide `docs/STOREFRONT_AI_CHAT.md` covers the chat endpoints, request
    body and limits, and the SSE events. Bold-name product cards: match
    normalised titles against `GET /v1/all-products?query=ecom` (strip
    `| Aquakart`), keep reply order, convert a string `discountPrice` with
    `Number()`. Non-product items (NRV, on-demand pumps) get no card. The guide
    also gives the questionnaire block format and parsing rules (chips, one
    composed reply), errors and quota, expected cards per question, and an
    acceptance checklist.
  - The questionnaire prompt rule now fixes a parseable format: a
    `Quick questions:` line, then one `N. Label: option / option` line per
    question, ending with `Reply in one message, e.g. ...`. Previously the
    example put every question on one line.
  - `docs/README.md` links the new guide.
- Files: `docs/STOREFRONT_AI_CHAT.md` (new), `docs/README.md`,
  `src/services/aiCatalogue.js`, `test/aiCatalogue.test.js`,
  `docs/CHANGELOG.md`.
- Validation: `node --check src/services/aiCatalogue.js` passed;
  `node --test test/aiCatalogue.test.js` 6/6 passed (now checks the
  questionnaire header and line format). The contract was checked against
  source (`src/routes/ai.js`, `src/controllers/ai.js`,
  `src/controllers/product.js`). No storefront code was changed or tested, and
  no live chat was run.
- Limitations/follow-up: the bold names and questionnaire are text conventions
  the model is told to follow, not a structured response field, so the
  frontend needs the plain-markdown fallback. Structured `products` and
  `questionnaire` fields in `done` / `data` would make this reliable.

### Storefront AI: recommend softeners by home type, not the whole category

- Request/problem: for a question like "I live in a villa", the storefront
  assistant named every softener (8L, Bathroom 5.5L, washing-machine unit and
  more) instead of the Auto 25 and Auto 40. The app shows a card for every
  bold product name, and the prompt even told the model to mention
  one-bathroom units when ruling them out. Softeners without "Resin Volume" in
  the description (for example Auto 25, 100L) got no size or home type.
- Changes/result:
  - Softener size now comes from the description's resin volume, or from the
    title when that is missing ("Automatic 8L", "Water Softener 40", "Auto 25").
  - Every softener is put in exactly one group: washing machine only; one
    bathroom (flat or apartment, washing/bathroom titles or ≤12 L); whole home
    (villa, duplex or independent house, 13–60 L); large building (apartment
    block, hostel, hotel or commercial, >60 L). Catalogue lines show
    `for <group>`, and a "Softeners by the home they suit" list is added to the
    prompt. On the live lineup the villa group is the 25 and the 40.
  - Prompt rules: bold only recommended products, never the ones being ruled
    out; name one or two fitting products and none from other groups; villas
    and homes with 2+ bathrooms get only the whole-home group; ask one short
    question when the home type is unclear.
  - Catalogue prices now treat a string `discountPrice` as a number, because
    one live softener stores it that way.
  - This entry also covers the earlier uncommitted villa wording in the same
    file, which this change replaces.
- Files: `src/services/aiCatalogue.js`, `test/aiCatalogue.test.js`,
  `docs/CHANGELOG.md`.
- Validation: `node --check src/services/aiCatalogue.js` passed;
  `node --test test/aiCatalogue.test.js` 4/4 passed;
  `node --test test/gemini.test.js test/aiQuota.test.js` 13/13 passed. ESLint
  reports quote/linebreak errors that the committed file already has (the repo
  uses Prettier formatting), so lint was not a gate. Product titles came from a
  read-only MCP listing of the live Softeners category. No live chat was run,
  so the model's answers have not been checked against the new prompt.
- Limitations/follow-up: the grouping is a prompt guide, so the model can
  still stray. The storefront decides which bold names become cards, and its
  matching was not reviewed (separate repo). The catalogue is cached for
  10 minutes after deploy. `aquakart_list_products` (MCP) fails when a product
  has a string `discountPrice`: its output schema expects a number. "Kent
  Automatic Water Softener 40" is filed under the subcategory
  "Wall-Mount-Ro-Purifiers". Neither was changed here.

### Storefront AI: softener installation spot (terrace or ground floor)

- Request/problem: for "where can we fix it, terrace or ground floor?", the
  assistant should give what each spot needs for regeneration.
- Changes/result: a new rule for automatic (whole-home and large-building)
  softeners in the catalogue prompt. Either spot is possible. Terrace: the
  overhead-tank pressure is too low for regeneration, so a pressure booster
  pump is needed, and the assistant recommends a listed pressure booster (live:
  "Grundfos 0.7hp Pressure Booster With 24Ltr Air tank", in Pressure Pumps).
  Ground level: fit a non-return valve (NRV) so water doesn't
  flow back and regeneration isn't interrupted. The assistant also suggests an
  AquaKart site visit. One-bathroom softeners fit at that bathroom's inlet.
- Files: `src/services/aiCatalogue.js`, `test/aiCatalogue.test.js`,
  `docs/CHANGELOG.md`.
- Validation: `node --check src/services/aiCatalogue.js` passed;
  `node --test test/aiCatalogue.test.js` 4/4 passed (now also checks both
  installation requirements are in the prompt). No live chat was run.
- Limitations/follow-up: the rule only adds wording to the prompt. A read-only
  MCP search of the live catalogue found no NRV product ("nrv", "valve"), so the
  NRV is described but gets no product card. Whether the 0.7hp booster suits
  every terrace install was not checked.

### Storefront AI: show all pressure boosters and on-demand 0.7–0.9 hp pumps

- Request/problem: when a booster is needed, show the pressure boosters and
  offer customised 0.7 to 0.9 hp pumps that are ordered on demand.
- Changes/result: the prompt gets a "Pressure boosters (listed): ..." line
  built from products in the Pressure Pumps category or with booster in the
  title. The category match is needed because one live title is spelled "Kent
  Pressure Bootser". A new rule: whenever a booster or pump comes up (terrace
  softener install, low pressure, or a direct question), bold every listed
  booster so each shows as a card. The assistant adds that customised 0.7 to
  0.9 hp pumps can be ordered on demand, with size and price confirmed by
  AquaKart after a site visit. The terrace rule now points to this one instead
  of recommending a single booster. Live boosters (read-only MCP listing):
  Kent Pressure Bootser, Grundfos 0.7hp Pressure Booster With 24Ltr Air tank.
- Files: `src/services/aiCatalogue.js`, `test/aiCatalogue.test.js`,
  `docs/CHANGELOG.md`.
- Validation: `node --check src/services/aiCatalogue.js` passed;
  `node --test test/aiCatalogue.test.js` 5/5 passed. No live chat was run.
- Limitations/follow-up: on-demand pumps are not catalogue products, so they
  get no card or price in the app. The "Bootser" typo in the live product title
  was not corrected.

## 2026-11-06

### MCP: product and coupon tools; error results without structuredContent

- Request/problem: add products read/add and coupons read/add to the MCP
  server. While testing with the SDK client, a separate problem turned up.
  Every MCP error result included `structuredContent` that didn't match
  the tool's output schema. SDK-based clients reject such results, so the
  real error code (for example `INSUFFICIENT_SCOPE`) never reached them.
- Changes/result:
  - **New tools:** `aquakart_list_products`, `aquakart_get_product`
    (`products:read`); `aquakart_create_product` (`products:write`);
    `aquakart_list_coupons`, `aquakart_get_coupon` (`coupons:read`);
    `aquakart_create_coupon` (`coupons:write`).
  - **Permissions:** new CRM permissions `products.read` and
    `products.manage`, assigned to no role. Only super-admin and role 1 have
    them, matching the admin-only CRM product routes. Coupon scopes use the
    existing `coupons.read` and `coupons.manage`. `products:write` and
    `coupons:write` start unticked on the consent page.
  - **Read limits:** product reads never return `dpPrice`, reviews or
    reviewer/customer ids. Coupon reads give `targetedAccounts` (a count)
    instead of customer ids.
  - **Product creation:** products go live immediately, because the model
    has no draft state. New products get `merchantEnabled: false` by
    default. Photos come from `aquakart_upload_image` media ids. The
    description is sanitized. Duplicate titles and SKUs are refused.
  - **Coupon creation:** coupons are drafts unless `status: "active"` is
    passed. Codes are stored uppercase. Percentages are capped at 100,
    `endsAt` must be in the future, and product/category ids are checked.
    Coupons can't be targeted at customer accounts.
  - **Idempotency and audit:** both writes are idempotent and audited
    (`mcp.product.create`, `mcp.coupon.create`). A hidden `mcpOperation`
    field (`select: false`) on `AquaProduct` and `AquaCoupon` lets a retry
    after a crash return the saved record instead of creating a duplicate.
  - **Shared images:** replacing a blog title image no longer deletes an
    MCP-uploaded image that a product uses.
  - **Error results:** they now carry the JSON only in `content[0].text`,
    with no `structuredContent`. Success results are unchanged.
- Files: `src/services/mcp/catalogTools.js` (new),
  `src/services/mcp/server.js`, `src/services/mcp/store.js`,
  `src/services/mcp/config.js`, `src/services/mcp/consentPage.js`,
  `src/services/mcp/oauthProvider.js`, `src/services/mcp/index.js`,
  `src/routes/mcp.js`, `src/constants/permissions.js`,
  `src/models/product.js`, `src/models/coupon.js`, `src/docs/mcp.js`,
  `swagger-output.json`, `test/mcpCatalogTools.test.js` (new),
  `test/mcpServer.test.js`, `docs/MCP_BLOG_PUBLISHING.md`,
  `docs/PROJECT_MAP.md`, `docs/CHANGELOG.md`.
- Validation:
  - `node --check` passed on every changed source file.
  - `node --test test/mcpCatalogTools.test.js test/mcpServer.test.js
test/mcpBlogTools.test.js test/mcpInstagram.test.js
test/blogRoutesRegression.test.js`: 46/46 passed. The new file runs 9
    tests, including a real SDK `Client` over `InMemoryTransport` that
    checks scope enforcement and error results.
  - Full `node --test`: 217/218 passed. The failure is the pre-existing
    `test/invoiceViews.test.js` invoice-destination test.
  - `npm run swagger` succeeded, then Prettier ran on `swagger-output.json`.
    Only the two MCP endpoint descriptions changed.
  - Unit tests and in-memory fakes only. I made no calls against MongoDB,
    Cloudinary or production, and created no products or coupons.
- Limitations/follow-up:
  - Not deployed.
  - **Reconnect:** existing connections must reconnect and tick the new
    scopes to use these tools.
  - **No edits through MCP:** there are no tools to update or delete
    products or to activate, pause or archive coupons; use the CRM.
  - **Image folder:** product photos added through MCP are stored under
    `Blogs/mcp_<hash>`, not `products/`.

### MCP: Aquakart logo on the consent page and logo references for AI images

- Request/problem: show the Aquakart logo on the MCP consent page. Give MCP
  clients (LLMs) the official logo files to use as references when they
  create images.
- Changes/result:
  - **Consent page:** shows the round badge logo provided by the user,
    white in dark mode and original otherwise. The CSP now allows images
    only from the logo's host (`res.cloudinary.com`).
  - **Brand tool:** new tool `aquakart_get_brand_assets` (no scope; any
    signed-in connection). It returns the clean PNGs (`logo_nt2v92.png`,
    `logo-white_rpvptt.png`) as `url` and the badge renditions as
    `previewUrl`. It also returns the usage rules (never redraw or
    recolour; original on light backgrounds, white on dark) and how to
    apply the exact logo with `applyBrandLogo`. The server `instructions`
    tell clients to call it before making branded images.
  - **Logo overlay:** the overlay logo now defaults to `logo_nt2v92` (and
    `logo-white_rpvptt` for `logoVariant: "white"`, a new
    `aquakart_attach_image` option). Before, `applyBrandLogo` returned
    `LOGO_NOT_CONFIGURED` until `AQUAKART_LOGO_PUBLIC_ID` was set.
    `AQUAKART_LOGO_PUBLIC_ID=none` turns overlays off.
  - **New optional env vars:** `AQUAKART_LOGO_WHITE_PUBLIC_ID`,
    `MCP_BRAND_LOGO_URL`, `MCP_BRAND_LOGO_WHITE_URL`,
    `MCP_CONSENT_LOGO_URL`, `MCP_CONSENT_LOGO_WHITE_URL`.
- Files: `src/services/mcp/config.js`, `src/services/mcp/consentPage.js`,
  `src/services/mcp/oauthProvider.js`, `src/services/mcp/blogTools.js`,
  `src/services/mcp/store.js`, `src/services/mcp/server.js`,
  `src/docs/mcp.js`, `swagger-output.json`, `.env.example`,
  `test/mcpBlogTools.test.js`, `test/mcpCatalogTools.test.js`,
  `test/mcpServer.test.js`, `docs/MCP_BLOG_PUBLISHING.md`,
  `docs/CHANGELOG.md`.
- Validation:
  - `curl` fetched all four logo URLs (two badges, two clean files): each
    returned 200 `image/png`.
  - `node --check` passed on the changed files.
  - MCP and blog regression tests: 49/49 passed. New tests cover the
    consent-page logo and CSP, the default and white overlay, and the
    brand tool over the SDK client.
  - Full `node --test`: 220/221 passed. The failure is the pre-existing
    `test/invoiceViews.test.js` test.
  - `npm run swagger` succeeded, followed by Prettier; only the
    `/v1/mcp` description changed.
  - I did not check the consent page in a browser, and I did not run the
    overlay against Cloudinary.
- Limitations/follow-up:
  - Not deployed.
  - **Logo fidelity:** image models may still distort a reference logo;
    only the overlay guarantees the exact file.
  - **Instagram:** Instagram uploads have no overlay option yet.

### MCP: category, subcategory and page SEO tools (CRUD and readiness)

- Request/problem: add CRUD for categories, subcategories and page SEO to
  the MCP server, plus SEO for all pages.
- Changes/result:
  - **New tools (15):**
    - categories and subcategories: `aquakart_list/get/create/update/delete_category`
      and the same for `_subcategory`
    - page SEO: `aquakart_list_seo`, `aquakart_get_seo`,
      `aquakart_create_seo`, `aquakart_update_seo`
    - `aquakart_get_seo_readiness`, the existing CRM readiness report over
      every page (static, product, category, subcategory, blog)
  - **Scopes:** `categories:read` and `categories:write` map to
    `products.read` and `products.manage`, since the CRM category routes
    are admin-only. `seo:read` and `seo:write` map to `seo.read` and
    `seo.manage`. The write scopes start unticked on the consent page.
  - **Rules, matching the CRM:**
    - deletes are refused while subcategories or products use the record
      (`CATEGORY_IN_USE`, `SUBCATEGORY_IN_USE`)
    - a subcategory can't move to another category while products use it
    - category creation needs a photo
    - SEO validation reuses `buildSeoPayload`
    - SEO has no hard delete; `active: false` switches a page off
  - **Extras:**
    - Titles must be unique, since the storefront looks them up by title.
    - Renames return a URL-change warning.
    - Replaced photos are never deleted from Cloudinary.
    - Updates and deletes accept `expectedRevision`.
    - Writes are idempotent and audited (`mcp.category.*`,
      `mcp.subcategory.*`, `mcp.seo.*`).
    - A hidden `mcpOperation` field (`select: false`) on `AquaCategory`,
      `AquaSubCategory` and `AquaSeo` makes create retries crash-safe.
    - A blog's replaced title image is now also kept when a category or
      subcategory uses it.
- Files: `src/services/mcp/taxonomySeoTools.js` (new),
  `src/services/mcp/taxonomySeoSchemas.js` (new),
  `src/services/mcp/server.js`, `src/services/mcp/store.js`,
  `src/services/mcp/config.js`, `src/services/mcp/consentPage.js`,
  `src/services/mcp/oauthProvider.js`, `src/services/mcp/index.js`,
  `src/routes/mcp.js`, `src/models/category.js`,
  `src/models/sub-category.js`, `src/models/seo.js`, `src/docs/mcp.js`,
  `swagger-output.json`, `test/mcpTaxonomySeo.test.js` (new),
  `docs/MCP_BLOG_PUBLISHING.md`, `docs/PROJECT_MAP.md`,
  `docs/CHANGELOG.md`.
- Validation:
  - `node --check` passed on every changed file.
  - `node --test test/mcpTaxonomySeo.test.js`: 7/7 passed, including SDK
    `Client` over `InMemoryTransport`.
  - Full `node --test`: 227/228 passed. The failure is the pre-existing
    `test/invoiceViews.test.js` test.
  - `npm run swagger` succeeded, followed by Prettier; only the MCP endpoint
    descriptions changed.
  - Fakes only: I ran nothing against MongoDB or Cloudinary, and the Mongo
    store queries and aggregation were not run against a real database.
- Limitations/follow-up:
  - Not deployed.
  - **Reconnect:** connections must reconnect and tick the new scopes.
  - **Stray photos:** photos replaced through MCP stay in Cloudinary.
  - **Readiness size:** the readiness report is capped at 200 pages per
    call.
  - **AI refresh:** the weekly AI SEO refresh can overwrite pages edited
    through MCP unless `aiLocked: true` is set.

### MCP sign-in: tolerant client registration, OAuth failure logs, manual client fallback

- Problem: a connector (the `ofid_…` reference format suggests ChatGPT)
  reported "Couldn't register with Aquakart's sign-in service".
  - **Live checks:** read-only probes of `api.aquakart.co.in` showed the
    metadata returns 200 and lists all scopes, and `/register` answers. It
    rejected a fake callback with a clear `invalid_client_metadata`, and the
    rate limit (19/20 left) was not the cause.
  - **Likely causes:** a registration was refused whenever the client
    offered _any_ redirect URI not on the allowlist, and the `*` callback
    match allowed only a single path segment.
  - **Diagnosis gap:** rejected registrations left no log, so the exact
    cause could not be seen.
- Changes/result:
  - **Redirect URIs:** registration keeps the allowlisted redirect URIs,
    drops unlisted extras, and fails only when none is allowed.
  - **Wildcard match:** `*` allowlist entries now match one or more
    URL-safe path segments (never a query string or `..`).
  - **Logging:** `mcp.oauth.register` is logged for every registration and
    `mcp.oauth.failed` for every failed `/register`, `/authorize`, `/token`
    or `/revoke`. No codes, tokens, secrets or PKCE verifiers are logged.
  - **Manual fallback:** `npm run mcp:grants -- add-client <name>
<redirectUri…>` pre-registers a public client for the connector's
    "OAuth Client ID" field, and `npm run mcp:grants -- clients` lists the
    registered clients.
- Files: `src/services/mcp/oauthProvider.js`, `src/services/mcp/config.js`,
  `src/routes/mcp.js`, `src/scripts/mcp-grants.js`,
  `test/mcpOAuthRegister.test.js` (new), `docs/MCP_BLOG_PUBLISHING.md`,
  `docs/CHANGELOG.md`.
- Validation:
  - `node --check` passed on every changed file.
  - The MCP suites plus the new `test/mcpOAuthRegister.test.js`: 55/55
    passed.
  - The live probes above were read-only, or rejected before anything was
    saved.
  - I did not register a real client or check ChatGPT end to end.
- Limitations/follow-up:
  - Not deployed.
  - **Unconfirmed cause:** the root cause is not confirmed. After you
    deploy, retry, then read the `mcp.oauth` log lines to see the exact
    redirect URI and auth method the client sent.

### Docs: MCP walkthrough with the Aquakart logos

- Request: a Markdown walkthrough of the MCP server, with the white and
  original logos.
- Changes/result: new step-by-step guide `docs/MCP_WALKTHROUGH.md`. It
  covers:
  - both logos (badge images, plus the clean files to use as references)
  - permissions
  - connecting Claude, Claude Code and ChatGPT
  - the consent page and its scopes
  - example requests for blogs, products, coupons, categories, SEO and
    Instagram
  - safety rules, troubleshooting, admin commands and what is still
    unverified

  It is linked from `docs/README.md`. The technical reference stays in
  `docs/MCP_BLOG_PUBLISHING.md`.

- Files: `docs/MCP_WALKTHROUGH.md` (new), `docs/README.md`,
  `docs/CHANGELOG.md`.
- Validation: docs only. I checked the content against the current source
  (`src/services/mcp/config.js`, `consentPage.js`, `server.js`,
  `taxonomySeoSchemas.js`, `src/scripts/mcp-grants.js`); I did not run any
  code.
- Limitations/follow-up: the guide describes the code in this repo. The
  registration fix and failure logs work only once deployed.

### Fix CRM subcategory edit: add `PUT /v1/subcategory-update/:id`

- Problem: editing a subcategory in the CRM did nothing.
  - **Cause:** the CRM sends `PUT /v1/subcategory-update/<id>`, but the
    backend only had `POST /v1/subcategory-update` with the id in the body.
  - **Live check:** a request with no token, so nothing could be written,
    returned 404 for the PUT route and 401 for the POST route.
- Changes/result:
  - Added `PUT /v1/subcategory-update/:id` (admin-only, same controller).
    The controller already reads the id from the path first, then from
    `id`/`_id` in the body.
  - The legacy POST route still works.
  - Swagger documents the new operation, and the POST description points
    to it.
- Files: `src/routes/sub-category.js`, `src/docs/categories.js`,
  `swagger-output.json`, `test/subcategoryRoutes.test.js` (new),
  `docs/CHANGELOG.md`.
- Validation:
  - `node --check` passed on the changed files.
  - `node --test test/subcategoryRoutes.test.js`: 3/3 passed with mocked
    models. They cover the CRM payload, the legacy POST, 401 without a
    token, 400 for a bad id and 404 for a missing subcategory.
  - `npm run swagger` succeeded; `/v1/subcategory-update/{id}` (put) is
    added under Subcategories with admin auth.
  - Full `node --test`: 233/234 passed. The failure is the pre-existing
    `test/invoiceViews.test.js` test.
  - I did not replay the CRM request against production.
- Limitations/follow-up:
  - Not deployed.
  - Photos sent as `{ id, secure_url }` objects (rather than data URIs
    or URLs) are still passed to Cloudinary upload by the existing
    controller. The CRM sent `photos: []` here, which keeps the existing
    photos.

### Fix subcategory photos: keep existing photos instead of re-uploading

- Problem: the subcategory create and update controller passed every
  `photos` entry to `cloudinary.uploader.upload`. Existing photos sent
  back by the CRM as `{ id, secure_url }` objects made the request fail
  with a 500. URLs already in Cloudinary were uploaded again as
  duplicates.
- Changes/result: new `resolveSubCategoryPhotos` in
  `src/controllers/sub-category.js`, used by create and update.
  - `{ id, secure_url }` entries are kept as they are.
  - `https://res.cloudinary.com/<own cloud>/…` URLs are kept, with the
    public id derived by `publicIdFromUrl` (transformations and version
    ignored).
  - Data URIs and other http(s) URLs are uploaded to `subcategories/` as
    before.
  - At most 10 photos. A non-array or unrecognised entry returns 400
    instead of 500.
  - On update, an omitted or empty `photos` still keeps the current
    photos. Replaced photos are still not deleted from Cloudinary (no
    change).
  - Swagger now describes the accepted photo forms.
- Files: `src/controllers/sub-category.js`, `src/docs/categories.js`,
  `swagger-output.json`, `test/subcategoryRoutes.test.js`,
  `docs/CHANGELOG.md`.
- Validation:
  - `node --check` passed.
  - `node --test test/subcategoryRoutes.test.js`: 6/6 passed with
    Cloudinary and models mocked. Coverage: mixed existing, own-URL and
    data-URI photos (one upload only), public-id parsing, and 400s for
    invalid entries.
  - Full `node --test`: 236/237 passed. The failure is the pre-existing
    `test/invoiceViews.test.js` test.
  - `npm run swagger` succeeded.
  - No production calls.
- Limitations/follow-up: not deployed. Category photo updates use
  multipart uploads and were not changed.

### CRM ↔ backend catalog CRUD audit: category photos, delete paths, product photo deletion

- Request: check the CRM ↔ backend connection for full CRUD on products,
  categories and subcategories.
- Method:
  - Read the CRM calls in `AQUACRM25DEV/src/services/apiService.ts`,
    `src/services/api.ts` (always JSON) and `ProductsTab.tsx` /
    `PhotoUploader.tsx` (photos are `{ id, secure_url }`; new picks carry a
    random id and a data: URI).
  - Compared them with the routes and controllers here.
  - The CRM repo was read only and not changed.
- Findings and fixes:
  - **Category create always failed from the CRM:** "No photos provided",
    because the backend read only multipart files and the CRM sends JSON.
    Create now also accepts a JSON `photos` array; multipart still
    works.
  - **Category update ignored JSON photos:** text saved, photo changes were
    lost. A JSON `photos` list now replaces the list. Existing entries are
    kept, new ones are uploaded to `categories/`, and only photos no longer
    in the list are deleted, after the save. Multipart behaviour is
    unchanged. `checkAdmin` now runs before multer on this route.
  - **Category and subcategory delete returned 404:** the CRM calls
    `DELETE category-delete/:id` and `subcategory-delete/:id`. Added both
    paths, with the same controller and the same in-use checks; the old
    paths stay.
  - **Product update deleted the photos it kept:** with a non-empty
    `photos` list it deleted _all_ previous Cloudinary photos, including
    the ones the CRM sent back to keep. It now deletes only removed photos
    (photos and AR photos), after the update is saved.
  - **Subcategory photos (correcting the earlier fix today):** a new CRM
    pick `{ id: <random>, secure_url: "data:…" }` was treated as an
    existing photo, which would have stored base64 in MongoDB. Shared rules
    now live in the new `src/utils/catalogPhotos.js`:
    - data URIs are always uploaded
    - URLs in our Cloudinary account are kept, with the public id read
      from the URL
    - other https entries with an id are kept
    - other URLs are uploaded
    - invalid entries return 400, with at most 10 photos
  - **Already matching:** products list/create/delete, categories list,
    subcategories list/create, and subcategory update (fixed earlier today).
- Files: `src/utils/catalogPhotos.js` (new),
  `src/controllers/category.js`, `src/controllers/sub-category.js`,
  `src/controllers/product.js`, `src/routes/category.js`,
  `src/routes/sub-category.js`, `src/docs/categories.js`,
  `swagger-output.json`, `test/catalogCrmContract.test.js` (new),
  `docs/PROJECT_MAP.md`, `docs/CHANGELOG.md`.
- Validation:
  - `node --check` passed on the changed files.
  - `node --test test/catalogCrmContract.test.js
test/subcategoryRoutes.test.js`: 12/12 passed, replaying the CRM's
    payload shapes with models and Cloudinary mocked.
  - Full `node --test`: 242/243 passed. The failure is the pre-existing
    `test/invoiceViews.test.js` test.
  - `npm run swagger` succeeded; the new delete paths and updated
    descriptions are present.
  - No production requests and no CRM UI run.
- Limitations/follow-up:
  - Not deployed.
  - **Cloudinary deletes:** `deleteMedia` in `src/controllers/product.js`
    calls `destroy` with `resource_type: "auto"`, which Cloudinary's
    destroy API may not accept. Removed product photos may therefore stay
    in Cloudinary; deletion errors are only logged. Not changed.
  - **Category photos:** category photos removed through the CRM are now
    deleted, as the multipart path already did. Subcategory photos are
    never deleted (unchanged).
  - **CRM payload:** the CRM still sends `user_id` and duplicate
    `category_id`/`category` fields; the backend ignores `user_id` for
    categories.

## 2026-11-05

### Storefront voice questions: `POST /v1/ai/transcribe`

- Request/problem: The storefront mic relied on the browser's Web Speech API,
  which most browsers lack or block, so voice questions didn't work. The
  storefront now records audio itself and needs it turned into text.
- Changes/result: `transcribeAudio` in `src/services/gemini.js` sends the clip
  inline to Gemini (temperature 0, verbatim, keeps the spoken language; "no
  speech" comes back empty). `AIOperations.transcribe` accepts
  `{ audio: base64, mimeType }` (WebM/Ogg/MP4/MPEG/AAC/WAV, up to 1 MB,
  about a minute), returns `{ text }` cut to the caller's prompt limit, is not
  counted, and returns the usual `AI_DAILY_LIMIT` 429 once today's questions
  are used up. Route uses `optionalUserAuth`. Swagger regenerated.
- Files: `src/services/gemini.js`, `src/controllers/ai.js`, `src/routes/ai.js`,
  `test/aiTranscribe.test.js`, `swagger-output.json`, `docs/CHANGELOG.md`.
- Validation: `node --check` on the three source files;
  `node --test test/aiTranscribe.test.js test/gemini.test.js test/aiQuota.test.js test/aiChatUpdate.test.js test/routeGroups.test.js`
  passed (23/23); `npm run swagger` succeeded. Not run: a live Gemini call,
  `npm run lint` (the installed ESLint finds no flat config).
- Limitations/follow-up: Needs deploying before the storefront mic works
  against production. `swagger-output.json` also picked up regeneration
  changes from earlier route edits.

### Remote MCP server for ChatGPT/Claude: blog drafts, publishing, Instagram

- Request/problem: Let ChatGPT, Claude and other MCP clients read, draft,
  illustrate and publish Aquakart blogs, and post Instagram creatives through
  Meta's API using temporary Cloudinary storage. Images must be cleaned up
  only after verified publication. No backend cron job and no Aureon. The
  task first asked for an Aureon REST API; the user replaced it mid-task
  with the MCP brief, so that partial work was folded in or deleted, not
  shipped.
- Changes/result:
  - **MCP endpoint:** `POST /v1/mcp` (Streamable HTTP, stateless, official
    `@modelcontextprotocol/sdk` 1.32.2). It is off (503) until
    `MCP_PUBLIC_BASE_URL` is set.
  - **OAuth 2.1:** served at the API root via the SDK's `mcpAuthRouter`
    with a MongoDB-backed provider.
    - DCR is limited to allowlisted ChatGPT/Claude/loopback redirects.
      Clients are public PKCE clients, so no secrets are stored.
    - Staff sign in on a consent page; each scope needs `blogs.manage` or
      the new CRM permission `instagram.publish`.
    - Codes and tokens are stored hashed. Refresh tokens rotate, and reuse
      or code replay revokes the grant. Staff status and permissions are
      re-checked on every request.
    - `npm run mcp:grants` lists and revokes grants.
  - **Tools (13):** `aquakart_list_blogs`, `_get_blog`, `_get_blog_status`,
    `_create_blog`, `_update_blog`, `_upload_image`, `_attach_image`,
    `_publish_blog`, `_upload_instagram_image`, `_publish_instagram`,
    `_get_instagram_status`, `_list_instagram_posts` and
    `_cleanup_instagram_asset`. Each has strict zod input/output schemas,
    per-tool scopes with an OAuth step-up hint, structured error codes,
    idempotency keys (`AquaMcpOperation` ledger), audit log entries and JSON
    log lines with correlation ids.
  - **Blogs:** stored in the existing `AquaBlog` collection, always created
    as drafts. HTML goes through an allowlist (`sanitize-html`). Duplicate
    content, titles and slugs are rejected. Only drafts are edited, and
    images survive partial updates. Publish runs quality checks, is atomic,
    and repeating it changes nothing.
  - **Blog model additions:** `updatedAt` (set by an update hook),
    `publishedAt`, and a hidden `integration` block with a unique partial
    `contentHash` index. Existing CRM/storefront behaviour is unchanged.
  - **Images:** ChatGPT file params, downloaded over HTTPS only from trusted
    hosts and only to public IPs (checked at connect time), or base64.
    Formats are detected from the bytes. Images are de-duplicated by
    SHA-256. Branded headers overlay a stored Cloudinary logo.
  - **Instagram:**
    - Temp images live in `aquakart/instagram-temp/`, with a Meta Graph
      client (token sent only in a header).
    - The lifecycle state machine uses persisted publish attempts, bounded
      container polling and reconciliation of lost `media_publish`
      responses, so nothing is re-posted blindly.
    - A durable MongoDB-leased cleanup worker deletes only the recorded
      temp public id 30 minutes (configurable) after verified publication,
      with exponential backoff. Cloudinary `not found` counts as cleaned.
  - **Gemini job:** unchanged. The guide documents how to disable it in the
    CRM.
- Files: `app.js`, `index.js`, `swagger-autogen.js`, `package.json`,
  `package-lock.json`, `.env.example`, `src/routes/mcp.js`,
  `src/services/mcp/{config,errors,operations,imageInput,blogTools,instagramTools,instagramGraph,oauthProvider,consentPage,server,store,index}.js`,
  `src/models/mcp/{mcpOperation,mcpMedia,oauth,instagramAsset}.js`,
  `src/validators/mcp/blog.js`, `src/models/blog.js`,
  `src/controllers/blog.js` (exports `validateTaxonomy`),
  `src/constants/permissions.js`, `src/docs/mcp.js`,
  `src/docs/routeGroups.js`, `src/scripts/mcp-grants.js`,
  `swagger-output.json`, `test/mcpServer.test.js`,
  `test/mcpBlogTools.test.js`, `test/mcpInstagram.test.js`,
  `test/blogRoutesRegression.test.js`, `test/support/mcpFakes.js`,
  `docs/MCP_BLOG_PUBLISHING.md`, `docs/README.md`, `docs/PROJECT_MAP.md`,
  `docs/CHANGELOG.md`.
- Validation:
  - `node --check` passed on all changed/new source files.
  - The four new test files pass 37/37 in unit tests with in-memory fakes:
    an HTTP end-to-end OAuth/MCP flow over localhost plus mocked
    Cloudinary/Meta/MongoDB.
  - Full `node --test`: 208/209. The one failure,
    `test/invoiceViews.test.js` "builds separate admin and customer invoice
    destinations", also fails with this task's tracked changes stashed.
  - `npm run swagger` succeeded and adds MCP/OAuth operations under "MCP".
    No existing operation changed; the diff is mostly regeneration
    formatting.
  - Not run: the server against a database, a real ChatGPT/Claude
    connection, real Cloudinary uploads, real Meta calls, any publish, and
    `npm run lint` (no ESLint flat config).
- Limitations/follow-up:
  - **Unverified ChatGPT behaviour:** OpenAI docs don't confirm that
    unattended scheduled tasks can call a custom MCP connector, skip write
    approvals, or pass generated images as file params. Scheduled publishing
    is unverified until an end-to-end scheduled run is done.
  - **Defaults to confirm:** the ChatGPT `download_url` host (default
    `*.oaiusercontent.com`) and the Meta API version (default `v26.0`).
  - **Instagram token:** the long-lived token isn't refreshed
    automatically.
  - **Rate limits and lockfile:** rate limits are per instance, and
    `pnpm-lock.yaml` was not updated (npm lockfile only).
  - **Deployment:** the reverse proxy must forward the root OAuth paths.
    `instagram.publish` must be assigned to a role.

### Fix Docker `npm ci` failure: lockfile out of sync for npm 10

- Problem: Jenkins build #228 (commit `9c70320`) failed at `npm ci` with
  "Missing: gcp-metadata@7.0.1 / google-logging-utils@1.2.0 from lock file".
  `mongoose`'s nested `mongodb@7.7.0` declares an optional peer
  `gcp-metadata@^7.0.1`. The root copy is 9.2.2, which doesn't satisfy it. The
  lockfile was written with npm 11, which leaves that peer out. The image's
  npm 10.9.9 (`node:22-alpine`) requires it to be listed.
- Result: regenerated the lockfile with `npx npm@10.9.9 install
--package-lock-only --ignore-scripts`. It adds only
  `node_modules/mongoose/node_modules/gcp-metadata@7.0.1` and
  `.../google-logging-utils@1.2.0`, both marked optional peers. No
  `package.json` or dependency version changes.
- Files: `package-lock.json`, `docs/CHANGELOG.md`.
- Validation: on a scratch copy of `package.json` and `package-lock.json`,
  `npm ci --omit=dev --ignore-scripts` passed with npm 10.9.9 (398 packages)
  and with local npm 11.16.0 (396 packages). I did not run a Docker or
  Jenkins build.
- Follow-up: regenerate the lockfile with npm 10 (or pin the same npm
  version locally and in the Dockerfile). Otherwise a lockfile written by
  npm 11 can break the build again.

## 2026-11-01

### Raise signed-in AI chat limit to 10 and stop scheduler errors without a DB

- Request/problem: Signed-in storefront customers were limited to 5 AI
  questions per day. Separately, the scheduler looked like it was failing. A
  read-only check of `AquaScheduledJob`/`AquaScheduledJobRun` showed all five
  built-in jobs with `lastStatus: success` and `failureCount: 0`. The failures
  were local: Node's resolver intermittently returned `querySrv ESERVFAIL` /
  `queryTxt ESERVFAIL` for the Atlas SRV record, although Windows'
  `Resolve-DnsName` resolved it. Mongoose does not retry a failed first
  connect, and `startScheduler()` kept ticking every 30s. So every tick logged
  `Scheduler tick failed` (buffering timeout) until restart.
- Changes/result: The default `AI_USER_DAILY_LIMIT` is now 10 (guests stay at
  3). Both remain overridable by env, and the variables are now listed in
  `.env.example`. `mongooseConnect()` retries the first connection up to 10
  times, 15s apart. The scheduler loop skips ticks while
  `mongoose.connection.readyState !== 1`, logging one "paused" and one
  "resumed" line instead of an error every 30s.
- Files: `src/services/aiQuota.js`, `test/aiQuota.test.js`, `.env.example`,
  `src/utils/db.js`, `src/services/scheduler/index.js`, `docs/CHANGELOG.md`.
- Validation: `node --check` on the three changed source files passed;
  `node --test test/aiQuota.test.js test/scheduler.test.js test/userRoles.test.js`
  passed 19/19. `npx eslint` could not run (no `eslint.config.*` in the repo).
  The DB retry and scheduler pause were not exercised live; the server was not
  started.
- Limitations/follow-up: A deployment that sets `AI_USER_DAILY_LIMIT=5`
  explicitly keeps 5. The storefront may show a hard-coded "5" in its copy.
  The local DNS issue itself is environmental (VPN/corporate DNS on the
  Ethernet adapter). Workarounds are a non-SRV `mongodb://` connection string
  or fixing the adapter's DNS order.

## 2026-10-29

### Return saved addresses with the signed-in account

- Request/problem: Addresses saved to the account never came back to the
  storefront after signing in again or on another device. `safeUser()` omitted
  them. `POST /user/update-details/:id` also let any signed-in user update any
  account, including `role`.
- Changes/result: (Made by the AQUAKARTECOM storefront session; reviewed here,
  then hardened in the next entry.) `safeUser()` now returns `dob`, `addresses`
  and `selectedAddress` for `POST /auth/google` and `GET /auth/me`.
  `update-details` accepts only the caller's own id (else 403) and no longer
  returns the password hash.
- Files: `src/controllers/googleAuth.js`, `src/controllers/user.js`,
  `test/userAccountDetails.test.js`.
- Validation: covered by the unit tests in the next entry. Not tried in a
  browser or against a live database.
- Limitations/follow-up: The storefront reloads the account from `/auth/me`, so
  this backend must be deployed before the storefront change shows addresses.

### Restrict profile updates to safe fields and stop phone-based reminder lookups

- Request/problem: The protected-field blocklist from the entry above still
  let shoppers set OTP and sign-in fields and dotted paths such as
  `invoices.0.invoiceId`, and email edits were silently ignored. Separately,
  `GET /service-reminders/mine` matched invoices by the profile phone (editable
  without verification) and by unverified email, so a shopper could set another
  customer's phone and see that customer's purchases.
- Changes/result: `update-details` now saves only an allowlist (`firstName`,
  `lastName`, `phone`, `dob`, `alternativeEmail`, `photo`, `gstDetails`,
  `addresses`, `selectedAddress`) and runs schema validators. A changed email
  returns 400 with a message (resending the current email is still accepted).
  An empty phone is `$unset` instead of stored as null. Duplicate phone returns
  409, and validation/cast errors return 400. Service reminders now use the
  same ownership rule as `/invoices/public/mine`: Firebase UID, or unclaimed
  invoices with the Google-verified email. The phone is no longer used.
- Files: `src/controllers/user.js`, `src/controllers/serviceReminders.js`,
  `test/userAccountDetails.test.js`, `test/serviceRemindersOwnership.test.js`,
  `docs/AUTH_GOOGLE_FIREBASE.md`, `docs/PRODUCT_SERVICE_REMINDERS.md`,
  `swagger-output.json`.
- Validation: `node --check` on both controllers passed;
  `node --test test/userAccountDetails.test.js test/serviceRemindersOwnership.test.js test/serviceReminders.test.js`
  passed 14/14 (mocked Mongoose). `npm run swagger` succeeded;
  `/v1/user/update-details/{id}` lists 200/400/401/403/409/500. Full
  `node --test`: 161/162 passed; the failure is the same `invoiceViews` test that
  already failed before these changes. Not run against a live database.
- Limitations/follow-up: Older storefront pages
  (`pageComponents/userDasboard/profle.js`, `pageComponents/checkout/index.js`)
  still show an editable email field and will now get the 400 if it is changed.
  Customers whose invoices match only by phone (no Google account bound and no
  verified email match) no longer see service reminders until the invoice is
  claimed. The unrouted `updateIdentifierDetails` in `src/controllers/user.js`
  is unsafe if it is ever mounted.

### Save the installation slot chosen at checkout

- Request/problem: The storefront asks for an installation day and slot at
  checkout, but the backend never received or stored it.
- Changes/result: (Made by another agent session; reviewed here, not modified.)
  Orders have an `installation: { day, slot }` field. Both
  `POST /checkout/orders/cod` and `POST /payments` read `req.body.installation`
  through `installationFrom()`, which keeps a `YYYY-MM-DD` day and a slot of up
  to 40 characters, and drops anything malformed without failing the order.
  Documented in `docs/COMMERCE_PLATFORM_API.md`.
- Files: `src/models/orders.js`, `src/services/checkout.js`,
  `src/controllers/checkout.js`, `src/controllers/payments.js`,
  `test/checkoutInstallation.test.js`, `docs/COMMERCE_PLATFORM_API.md`.
- Validation: `node --test test/checkoutInstallation.test.js` passed 2/2. Also
  covered by the full run above. Not tried with a real order.
- Limitations/follow-up: The day is only format-checked, so past dates or
  impossible dates such as `2026-02-31` are accepted. There is no
  requested/confirmed status. The CRM order screens and new-order notifications
  do not show the slot yet. The storefront must send `installation` with both
  order requests.

## 2026-10-28

### Public recent-purchases demand feed from invoices

- Request/problem: The e-commerce store needs to show the latest purchases
  from the shopper's area so customers can see which products are in demand.
- Changes/result: Added public `GET /v1/storefront/recent-purchases` with
  optional `area` (literal, case-insensitive address match, max 60 chars),
  `limit` (1-20, default 10) and `days` (1-90, default 30, by invoice
  `createdAt`). Quotations are excluded. It returns `recent` purchase lines (product
  name/slug/id, quantity, locality picked from the free-text address or the
  requested area, time rounded down to the hour) and `trending`: top 5
  products by invoice count, plus units. Only address, products and createdAt
  are selected; names, phones, emails, invoice numbers and full addresses never
  leave the service. Responses are cacheable (60s, CDN 300s). Added an explicit
  Swagger contract in the Storefront group.
- Files: `src/services/storefrontDemand.js`,
  `src/controllers/storefrontStats.js`, `src/routes/storefront.js`,
  `src/docs/storefront.js`, `app.js`, `swagger-autogen.js`,
  `swagger-output.json`, `test/storefrontDemand.test.js`,
  `docs/PROJECT_MAP.md`.
- Validation: `node --check` on each changed JS file passed;
  `node --test test/storefrontDemand.test.js` passed 4/4 (unit tests with
  mocked Mongoose, no database). `npm run swagger` succeeded and the
  generated operation has the Storefront tag, the `area`/`limit`/`days` params
  and 200/500 responses. Full `node --test`: 150/151 passed; the failure
  (`test/invoiceViews.test.js` "builds separate admin and customer invoice
  destinations from one id") also fails with this change stashed, so it was
  already failing. Not run against a live database.
- Limitations/follow-up: Locality extraction is a heuristic over free-text
  addresses (last comma/line segment that isn't the city, state, PIN or a house line;
  falls back to Hyderabad/Secunderabad or null). The `area` filter is an
  unindexed regex within the date window. Paid status is not filtered,
  matching `/v1/storefront/stats`. Migrated invoices may carry migration-time
  `createdAt` values. `swagger-output.json` already had uncommitted changes
  before this regeneration. The storefront UI does not use the feed yet.

## 2026-10-26

### CRM customer AI review and Q/A-to-blog draft workflow

- Request/problem: CRM needs a customer user view with their AI questions and
  answers so editors can create blog articles from real conversations.
- Changes/result: Added a safe, paginated customer directory with chat statistics,
  customer-owned transcript/Q/A lookup, source-linked article listing, and
  selected-question blog generation. Added customers.read, ai.chats.read and
  blogs.manage scopes; existing administrators retain access. Reused current
  customer profile management and blog editing rather than creating duplicate
  account or publishing systems. Generation redacts known/common personal details,
  restricts HTML, validates output, stores an unpublished draft, records hidden
  source IDs and writes an audit event. Public blog-by-ID access now excludes
  drafts; explicit administrator status=draft/all reads remain available.
- Files: `src/constants/permissions.js`, `src/models/blog.js`,
  `src/controllers/crm/aiUsers.js`, `src/services/crm/customerAi.js`,
  `src/routes/crm/ai.js`, `src/controllers/blog.js`, `src/routes/blog.js`,
  `src/docs/crmCustomerAi.js`, `app.js`, `swagger-autogen.js`,
  `swagger-output.json`, `test/crmCustomerAi.test.js`,
  `test/crmCustomerAiDocs.test.js`, `docs/CRM_CUSTOMER_AI.md`,
  `docs/README.md`, `docs/PROJECT_MAP.md`, `docs/CHANGELOG.md`.
- Validation: `node --test test/crmCustomerAi.test.js test/crmCustomerAiDocs.test.js test/aiBlogDrafts.test.js test/crmAiChats.test.js test/crmAiDocs.test.js test/crmSalesFoundation.test.js test/routeGroups.test.js`
  passed all 41 tests, including mocked AI/storage behavior and Swagger schema
  validation. Ran with sandbox escalation because installed dependency files
  were inaccessible in the sandbox. `npm.cmd run swagger` succeeded with the
  same dependency-read escalation. Syntax checks passed for changed runtime
  modules; checked the six generated customer editorial operations for their
  CRM / AI group and staff security and verified documentation links.
- Limitations/follow-up: No live database/provider or browser end-to-end test.
  The separate CRM frontend needs its user directory, transcript selection and
  Create blog actions wired to these endpoints. No guest/trimmed history recovery;
  manual fact/privacy review remains necessary. Each POST creates a new draft;
  callers must prevent repeated clicks. Existing unrelated edits were preserved.

## 2026-10-25

### Add backend agent navigation and documentation maintenance rules

- Request/problem: Agents need a clear backend overview without repeatedly
  scanning the entire repository, plus dated records after LLM changes.
- Changes/result: Added repository-wide agent instructions, a domain-based source
  map, a documentation index, and this task log. Required scoped discovery,
  accurate validation reporting, API documentation maintenance, and same-task
  updates to the dated log. Linked the entry points from the backend README.
- Files: `AGENTS.md`, `docs/README.md`, `docs/PROJECT_MAP.md`,
  `docs/CHANGELOG.md`, `readme.md`.
- Validation: Reviewed mapped paths against local source, route mounts in
  `app.js`, startup behavior in `index.js`, package scripts, and Docker setup.
  A Node filesystem/assertion check verified 24 local Markdown links and 111
  explicitly referenced source/test paths; all passed.
- Limitations/follow-up: Documentation-only change; application tests and live
  integrations were not run. Existing AI chat, coupon, and generated Swagger edits were
  left untouched. Future dated entries depend on agents following `AGENTS.md`;
  no automatic watcher was installed.

### Persist private CRM AI conversations with history and pinning

- Request/problem: General CRM AI generation had no saved conversation list,
  server-loaded history, or chat management for staff.
- Changes/result: Added staff-owned chats with create/list/read/rename/pin/unpin/
  archive/restore/delete endpoints. Both generation variants return sessionId
  after saving completed turns; continuation uses owned server history. Added
  pinned-first pagination, literal title search, input validation, bounded message
  retention, and optimistic conflict detection for concurrent sends or deletion.
  Storefront chats and invoice assistant sessions remain separate. Added explicit
  Swagger contracts and a CRM API integration guide.
- Files: `src/models/crm/aiChat.js`, `src/services/crm/aiChats.js`,
  `src/controllers/crm/aiChats.js`, `src/routes/crm/ai.js`,
  `src/controllers/ai.js`, `src/docs/crmAi.js`, `app.js`, `swagger-autogen.js`,
  `swagger-output.json`, `test/crmAiChats.test.js`, `test/crmAiDocs.test.js`,
  `docs/CRM_AI_CHATS.md`, `docs/README.md`, `docs/PROJECT_MAP.md`, `docs/CHANGELOG.md`.
- Validation: `node --test test/crmAiChats.test.js test/crmAiDocs.test.js test/aiChatUpdate.test.js test/gemini.test.js test/aiInvoiceDraft.test.js test/routeGroups.test.js`;
  29 tests passed, including mocked generation/SSE persistence, ownership,
  pin/unpin, search/pagination, archive rejection, failure handling, concurrent
  append conflicts, and Swagger 2 schema validation. `node --check` passed for
  changed runtime modules. `npm.cmd run swagger` succeeded; checked seven CRM
  chat/generation operations for the CRM / AI group and staff token security.
- Limitations/follow-up: No live MongoDB/AI-provider or frontend end-to-end check.
  Only the latest 200 messages are retained; generation uses the last 30. Old
  stateless CRM chats have no server history to migrate. The separate CRM frontend
  still needs to connect its conversation sidebar/actions to these APIs. Existing
  unrelated working changes were preserved.
