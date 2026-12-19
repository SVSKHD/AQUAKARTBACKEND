# Aureon Music for Reels

Aquakart renders every Reel silently on its own server, as before. When Aureon Music is set up, the backend then asks Aureon for licensed music and has Aureon mix it into that video. The visuals are not changed: the same frames are re-encoded with an audio track added.

Aureon is optional. If anything goes wrong, the Reel keeps its silent video and the post goes on to approval and publishing as usual. Aquakart keeps no music library of its own for this: tracks are listed and played straight from Aureon. The existing Audio Library (`AquaSocialAudio`, Cloudinary) is untouched and still works when the provider is `library`.

Contract source: Aureon's `docs/openapi-music.json` and `docs/47-aquakart-music-integration.md` (base path `/api/v1/music`).

## Configuration

**Secrets** go in CRM → Blog Automation → Settings → Providers & keys → "Aureon Music". They are stored in the encrypted settings store and are never sent to the browser; the environment variable is used only when nothing is stored.

| Setting                                | Stored name                     | Env fallback                           | Notes                                                        |
| -------------------------------------- | ------------------------------- | -------------------------------------- | ------------------------------------------------------------ |
| Base URL                               | `aureon_music_base_url`         | `AUREON_MUSIC_BASE_URL`                | https only, no credentials, e.g. `https://music.example.com` |
| API key                                | `aureon_music_api_key`          | `AUREON_MUSIC_API_KEY`                 | `amk_…`, sent as `Authorization: Bearer`, never logged       |
| Cloudflare Access client id (optional) | `aureon_music_cf_client_id`     | `AUREON_MUSIC_CF_ACCESS_CLIENT_ID`     | only when the host sits behind Cloudflare Access             |
| Cloudflare Access secret (optional)    | `aureon_music_cf_client_secret` | `AUREON_MUSIC_CF_ACCESS_CLIENT_SECRET` |                                                              |
| Timeout (seconds)                      | `aureon_music_timeout_seconds`  | `AUREON_MUSIC_TIMEOUT_SECONDS`         | 5–120, default 30, applied to each request                   |

The **Test** button (`POST /v1/crm/content-automation/providers/aureon/test`) calls `GET /health` and a one-item `GET /tracks`. It reports health, worker and queue state and how many tracks are cleared for commercial use. It never renders.

**Behaviour** lives in `settings.social.music` (Blog Automation → Settings → Social media → Music):

| Field            | Default                      | Meaning                                                                                                          |
| ---------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `provider`       | `aureon`                     | `aureon` for the direct API, `library` for the older Audio Library                                               |
| `autoSelect`     | `true`                       | Automatic Reels ask Aureon for a track. When it is off, automatic Reels stay silent unless someone picks a track |
| `silentFallback` | `true`                       | If music fails, keep the silent video. When it is off, the render fails with `MUSIC_UNAVAILABLE` and is retried  |
| `renderWaitSec`  | `300`                        | How long one render waits for Aureon (60–600), within the 15-minute render lease                                 |
| `volume`         | `1`                          | Music volume sent to Aureon (0.1–2)                                                                              |
| `brandTone`      | `premium, calm, trustworthy` | Sent to `POST /recommend`                                                                                        |

Aureon is used only when `provider` is `aureon` **and** a base URL and key are stored. Otherwise Reels behave exactly as before.

**On the Aureon side:** its owner must add `res.cloudinary.com` to `MUSIC_FETCH_HOSTS`. Aureon fetches the silent MP4 from Cloudinary; without that host every mix is refused with `host_not_allowed` and Reels stay silent.

## Flow

1. The Reel's settings carry `config.music` (`selection: automatic | manual`, `trackId` for manual, start, volume, fades). Its digest is part of the render hash, so picking another track queues a new video. Older hashes without music are unchanged.
2. `renderNext` renders the silent MP4 with FFmpeg and uploads it to Cloudinary, as before.
3. Music (`src/social/reels/music.js`, which never throws):
   - **Automatic:** `POST /recommend` with the campaign topic, blog title, caption, the brand tone, `target_duration_seconds` = video length, instrumental and commercial only, recent tracks excluded. The first result that is ready and cleared for commercial use is taken, and its suggested segment is used as the start.
   - **Manual:** `GET /tracks/{id}`, which must be ready and cleared for commercial use (`MUSIC_NOT_ELIGIBLE` otherwise).
   - `POST /render`, mode `video`. The video is the silent MP4's URL and length; `loop: true`; `mix_with_source: false`; `crf 21`, `preset medium`, the profile's size and fps, `audio_bitrate_kbps 128`; `external_ref: social-post:<id>`. The `idempotency_key` (also the `Idempotency-Key` header) is `aq-reel-<post>-<settings hash>-<video sha>-<track>`, so a retried render never makes a second Aureon job.
   - `GET /jobs/{id}` is polled (2 s rising to 15 s) until it finishes or `renderWaitSec` passes.
   - The output is downloaded from Aureon's own origin only. Its size (≤ 150 MB) and SHA-256 must match the job's values. Then it goes through the same FFprobe checks as our own renders with an audio stream required, plus keyframes and a loudness check (silent "music" is refused).
4. **Mixed:** the mixed MP4 is stored (`…_m`), the silent copy is deleted from Cloudinary, the video becomes ready, and `DELETE /jobs/{id}` releases Aureon's temporary files. `reel.render.music` records the provider, track (title, artist, licence), start, reasons and job.
5. **Silent:** on any failure the silent video becomes ready. `reel.render.music.state = "silent"` records the step, code and message, the Aureon job is cancelled or released, and no paid artwork is regenerated.
6. Approval, scheduling and publishing are unchanged. Approval waits for the video to be ready, so music is settled before anyone approves, and an approved post is never changed by music.
7. After publishing, a mixed Reel records the Aureon track in `campaign.audio` (provider, trackId).

**Failures that fall back to silent:**

- `NOT_CONFIGURED`, `AUTH` (401), `FORBIDDEN` (403, including Cloudflare Access pages), `UNAVAILABLE` (5xx), `TIMEOUT`, `NETWORK`, `RATE_LIMITED`;
- `MUSIC_NO_TRACK`, `MUSIC_NOT_ELIGIBLE`, `MUSIC_RENDER_FAILED` (Aureon job failed, e.g. `host_not_allowed`), `MUSIC_TIMEOUT`, `MUSIC_OUTPUT_INVALID` (SHA, size, origin or FFprobe problems).

429 and 502/503/504/507 are retried briefly, honouring `Retry-After` (capped at 15 s).

**Encoding:** Aureon encodes H.264 High profile at our size and fps. Our checks then validate it against the post's profile. A profile that demands something else (e.g. Baseline) fails the check and falls back to silent.

## CRM routes

| Route                                                   | Permission    | What                                                                                                           |
| ------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------- |
| `GET /v1/crm/social-posts/audio/aureon/status`          | `social.read` | health, worker, queue, commercial track count, error code/message, music settings                              |
| `GET /v1/crm/social-posts/audio/aureon/categories`      | `social.read` | categories with track counts                                                                                   |
| `GET /v1/crm/social-posts/audio/aureon/tracks`          | `social.read` | `q, category, mood, genre, instrumental, minDurationSec, maxDurationSec, page, pageSize ≤ 50`; commercial only |
| `GET /v1/crm/social-posts/audio/aureon/tracks/:trackId` | `social.read` | one track                                                                                                      |
| `POST /v1/crm/social-posts/audio/aureon/recommend`      | `social.read` | `{ postId?, topic?, mood?, durationSec? }` → ranked tracks with the suggested segment                          |
| `GET /v1/social/audio/aureon/:trackId/preview?exp&sig`  | signed link   | streams Aureon's preview (Range supported); links are signed for one track and expire                          |

A Reel is set to a track with the existing `PUT /v1/crm/social-posts/:id/reel` using `config.audioMode: "manual"` and `config.music: { trackId, startSec?, title?, artist? }`.

Each track in a list carries `previewUrl` (signed, on this API), `usable` and the licence (`eligible`, `problems`). The API key never reaches the browser.

## Tests

`test/aureonMusic.test.js` uses a fake Aureon and no network. It covers:

- the auth and Cloudflare headers, and the key never appearing in errors;
- not configured, http refused, Cloudflare Access, 503, timeout, network, the 429 retry and the `Idempotency-Key` header;
- the download origin and SHA checks, and Test connection;
- automatic and manual mixing (uncleared tracks skipped or refused) and every failure with job release;
- the full Reel render (mixed replaces silent, silent copy deleted, job released);
- the silent fallback for four failure types, `silentFallback` off, the provider choice, approval waiting for the video;
- the signed preview proxy.

Nothing was run against a live Aureon from this repo.
