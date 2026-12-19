# Image generation (OpenAI GPT Image 2.6)

Paid images for Blog Automation: blog banner artwork, Instagram photo
squares and festival greetings. Claude still writes every text (articles,
SEO, captions, hashtags, scenes and image prompts); OpenAI only turns a
prompt into a picture. Nothing is ever published automatically: every post
ends as a draft that staff approve in the CRM.

## Architecture

```
dispatcher (cron */5, ScheduledJob "content-automation")
  └─ channel stages (blog / instagram_square / instagram_festival)
       write  ─ Claude (claude-haiku-5-5): text + scene/prompt
       image  ─ image service  (src/content/images/service.js)
                 ├─ settings + key  (aqua-env, CRM screen)
                 ├─ ledger row per idempotency key  (content_image_generations)
                 ├─ atomic budget reservation       (content_image_budget)
                 ├─ OpenAI Image API (src/content/providers/openai.js)
                 └─ Cloudinary store (aquakart/content/ai/<sha>)
       brand  ─ sharp: real logo file + text (src/content/lib/banner.js)
       validate, draft ─ blog draft / Instagram DRAFT (CRM approval)
```

A central imaging worker (Spasta / Aureon) was **not** found in any
repository in this workspace, so no client for it exists yet. The image
service has a provider-neutral interface (`validateConfig`, `estimate`,
`generate`, `edit`, `getJob`, `listUsage`, `budget`, `cancel`, `resolve`,
`reconcile`). To move generation into a worker later, implement the same
interface with an authenticated HTTP client and pass it as
`providers` / a new service; no stage code changes. Cross-service
connectivity has not been built or tested.

## Settings (CRM → Blog Automation → Settings)

Stored in the `CONTENT_AUTOMATION` aqua-env entry, merged over
`DEFAULT_SETTINGS` (`src/content/settings.js`). No environment variables.

| Field                                   | Default                  | Notes                                                                      |
| --------------------------------------- | ------------------------ | -------------------------------------------------------------------------- |
| `imageGeneration.provider`              | `openai`                 | `openai` or `gemini` (no automatic switch between them)                    |
| `imageGeneration.openai.enabled`        | `false`                  | Off until the key is tested and one smoke-test image approved              |
| `imageGeneration.openai.model`          | `gpt-image-2.6-flare`    | Only the 2.6 ids are accepted                                              |
| `imageGeneration.openai.premiumModel`   | `gpt-image-2.6-sunburst` | Used only when a caller asks for premium **and** `premiumEnabled` is on    |
| `imageGeneration.openai.premiumEnabled` | `false`                  | Never used as an automatic fallback or escalation                          |
| `imageGeneration.openai.quality`        | `medium`                 | `low` / `medium` / `high`                                                  |
| `imageGeneration.openai.complexity`     | `medium`                 | `low` / `medium` / `high` (no separate fee per OpenAI; affects latency)    |
| `imageGeneration.openai.outputFormat`   | `webp`                   | `webp` / `jpeg` / `png` (compression 90)                                   |
| `imageGeneration.openai.maxSizeKb`      | `1024`                   | Target for local exports                                                   |
| `imageGeneration.openai.useFor`         | all `true`               | `blogBanners`, `instagram`, `festivals`                                    |
| `imageGeneration.geminiImagesEnabled`   | `false`                  | Gemini image adapter kept but off. Gemini **text** features are untouched  |
| `imageGeneration.budget.totalUsd`       | `50`                     | Prepaid credit set aside                                                   |
| `imageGeneration.budget.capUsd`         | `48`                     | Hard stop ($2 safety buffer); cannot exceed `totalUsd`                     |
| `imageGeneration.budget.warnBelowUsd`   | `5`                      | Warning when the estimated remainder falls to this                         |
| `imageGeneration.budget.dailyLimit`     | `10`                     | Paid requests per day (Asia/Kolkata)                                       |
| `instagram.imageSource`                 | `photo`                  | `photo` / `blog_illustration`; the old value `gemini_photo` reads as photo |

Fixed in code (not settings): approval is always required
(`APPROVAL_REQUIRED = true`) and nothing is auto-published
(`AUTO_PUBLISH = false`).

### The API key

**Where:** CRM → Blog Automation → Settings → Providers & keys → **OpenAI API
key (images)**. It is stored encrypted in MongoDB `aqua-env` as
`CONTENT_OPENAI_API_KEY` (same encryption as every other provider key; needs
the server's existing `AQUA_ENV_ENCRYPTION_KEY`). It is write-only in the
CRM (shown as `••••last4`), sent only in the `Authorization` header, and
never written to logs, ledger rows, image metadata or responses. Do not add
it to `.env` or Jenkins.

## What happens per request

1. Off, no key, or provider not `openai` → `PENDING_CONFIGURATION` (nothing
   sent, nothing reserved). Blog banners then use the free Claude SVG;
   Instagram squares reuse the blog illustration (warning on the Slot
   board); festival greetings stop with "pending configuration" and can be
   retried from the Slot board once images are on.
2. Ledger row for the idempotency key (`<job key>:image:openai` for blog
   banners, `<job key>:image:v<n>` for Instagram, `smoke:<date>` for the smoke
   test):
   - `succeeded` → the stored picture is returned, **no new charge**
     (stage retries are free);
   - `uncertain` → refused until a person resolves it (CRM);
   - `reserved` and younger than 15 min → `IN_PROGRESS` (retried later);
     older → marked `uncertain` (the server stopped mid-request);
   - `failed` / `refused` / `abandoned` → a new attempt may run (the old row
     is kept as `<key>~<time>`).
3. Estimate (`src/content/images/pricing.js`) is reserved with one
   conditional pipeline update on the budget document: `spent + reserved +
estimate ≤ capUsd` and `dayCount < dailyLimit`. Concurrent requests
   cannot pass the cap together. Refusals: `BUDGET_EXHAUSTED`,
   `DAILY_LIMIT` (not retried).
4. One request to `POST /v1/images/generations` (or `/images/edits` with
   reference images as data URLs). n = 1, `moderation: auto`.
5. Outcome:

   | Outcome                                | Ledger      | Charged to budget            | Retried automatically |
   | -------------------------------------- | ----------- | ---------------------------- | --------------------- |
   | 200 with image                         | `succeeded` | real `usage` (else estimate) | –                     |
   | 401 / 403 / 404 / 400 / 5xx            | `failed`    | 0                            | no                    |
   | 400 moderation blocked on the output   | `failed`    | estimate (maybe billed)      | no                    |
   | 429 rate limit                         | `failed`    | 0                            | yes (stage retry)     |
   | 429 quota / billing                    | `failed`    | 0                            | no                    |
   | timeout / connection cut after sending | `uncertain` | estimate (maybe billed)      | no, needs a person    |
   | host unreachable before sending        | `failed`    | 0                            | yes                   |

   Error codes for setup problems: `AUTH`, `ORG_VERIFICATION_REQUIRED`,
   `MODEL_ACCESS`, `MODEL_NOT_FOUND`, `QUOTA_EXCEEDED`.

6. The picture is stored in Cloudinary (`aquakart/content/ai/<sha256>`)
   before anything else, then the cost is settled.

No automatic premium escalation, no fallback model, no fallback to another
paid provider: after an OpenAI failure a blog banner goes straight to the
free Claude SVG, an Instagram square to the blog illustration. A duplicate
picture is not re-rolled with OpenAI (one try; the free/legacy Gemini path
keeps its 3 tries).

## Cost accounting

Prices (model pages, checked 2026-12-09, same for Flare and Sunburst):
text input $5 / 1M tokens, image input $8 / 1M, image output $30 / 1M.
OpenAI publishes no per-image table for 2.6, so the estimate uses the GPT
Image output-token counts per quality for 1024×1024 (low 272, medium 1056,
high 4160), scaled by pixels, plus the prompt and any reference images, ×
1.5 safety. Typical estimate: ~$0.05 for a medium 1024×1024 picture. After
each request the real `usage` replaces the estimate. Input tokens without a
breakdown are priced at the image rate and all output at the image-output
rate, so the figure is never below the real charge.

These are **application estimates, not the OpenAI account balance**. Other
applications can use the same credit. Compare with
platform.openai.com → Usage now and then and use **Reconcile** in the CRM
(`POST /images/budget/reconcile { spentUsd, note }`), which sets the spent
figure and keeps a history.

## Formats

`src/content/images/formats.js` cuts exact sizes locally from the nearest
provider size (cover crop, `attention` position, deterministic):

| Format        | Final       | Generated at | Safe margins (top / bottom) |
| ------------- | ----------- | ------------ | --------------------------- |
| `square`      | 1080 × 1080 | 1024 × 1024  | 5 % / 5 %                   |
| `portrait`    | 1080 × 1350 | 1024 × 1536  | 5 % / 5 %                   |
| `carousel`    | 1080 × 1350 | 1024 × 1536  | 5 % / 5 %                   |
| `story`       | 1080 × 1920 | 1024 × 1536  | 14 % / 20 %                 |
| `reel_cover`  | 1080 × 1920 | 1024 × 1536  | 12.5 % / 20 %               |
| `blog_banner` | 1920 × 1080 | 1536 × 1024  | 6 % / 6 %                   |

`fitToFormat` encodes WebP (or JPEG/PNG) and lowers quality step by step
(90 → 60) to fit `maxBytes`; `toPublishingJpeg` makes the JPEG copy Meta
needs. The pipeline itself still makes 1000×1000 squares and 1920×1080
banners through `src/content/lib/banner.js`, which also places the **real
logo file** (never generated; white logo on photos, original on light
layouts) in its reserved, clear zone.

## CRM API (`/v1/crm/content-automation`)

| Method | Path                       | Permission        | Purpose                                                            |
| ------ | -------------------------- | ----------------- | ------------------------------------------------------------------ |
| GET    | `/images?limit=30`         | `settings.read`   | Provider status, problems, budget (app estimate), last requests    |
| GET    | `/images/estimate`         | `settings.read`   | `size`, `quality`, `premium`, `promptChars` → estimated USD        |
| POST   | `/images/:key/resolve`     | `settings.manage` | Uncertain / unstored request → `abandoned` (a new attempt may run) |
| POST   | `/images/budget/reconcile` | `settings.manage` | `{ spentUsd, note }` from OpenAI's usage page                      |
| POST   | `/providers/openai/test`   | `settings.manage` | Reads the model records with the key (free; no image is made)      |

Resolve and reconcile are written to the audit log.

## Activate and validate (in this order)

1. CRM → Blog Automation → Settings → Providers & keys → **OpenAI API key
   (images)** → paste the key → Save.
2. Same row → **Test**. Expect "OpenAI key OK (gpt-image-2.6-flare
   available)". A 404/403 means the key's organization has no access yet
   (organization verification: platform.openai.com → Settings →
   Organization → Verify).
3. On the server, in the backend folder:
   ```
   npm run images:smoke              # dry run: setup + estimate, sends nothing
   npm run images:smoke -- --confirm # ONE image + logo + ONE Instagram draft
   ```
   It works while images are still switched off; key, cap and daily limit
   still apply. Running it again the same day reuses the stored picture.
   Nothing is published.
4. CRM → Social Posts: check the "OpenAI smoke test" draft. Reject it when
   done.
5. Only then: Settings → Image generation → switch **OpenAI images** on.

## Rollback

- Fastest: CRM → Settings → Image generation → switch OpenAI images **off**.
  Everything else keeps running (Claude SVG banners, blog-illustration
  squares). No deploy needed.
- Gemini photos as before: provider **Gemini** + **Gemini images on**.
- Code: revert the merge commit of `feat/openai-images` and redeploy through
  Jenkins. The two new collections (`content_image_generations`,
  `content_image_budget`) are only read by this feature and can stay.
  Stored settings with the new fields are rejected by the older code's
  strict schema, so before reverting the code remove `imageGeneration` from
  the `CONTENT_AUTOMATION` entry (or save the settings once from an older
  CRM). `instagram.imageSource: "photo"` must be set back to
  `gemini_photo` for the older code.

No database migration is needed: new settings get their defaults through the
merge with `DEFAULT_SETTINGS`; the collections are created on first write.

## Image studio (on demand: Generate, queue, requeue)

CRM → Blog Automation → **Image studio**. Staff enter a topic (or pick a
blog) and an optional note, press **Generate** and confirm the cost. One
`instagram_studio` job (kind `studio`, key `<date>:studio-<requestId>`) is
queued and the normal blog job runs it:

| Step             | What happens                                                                                                                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plan             | topic, or the blog's title and summary; recent scenes                                                                                                                                                                                         |
| write            | Claude writes the concept: eyebrow, headline, subline, **scene**, caption, alt text (`buildStudioPrompt`)                                                                                                                                     |
| image            | OpenAI GPT Image makes the photo from that **same scene** (`purpose: instagram_studio`, ledger key `<job>:image:v0`, 1024x1024). Only OpenAI: no Gemini, no switch. No "too like a recent post" check, so a paid picture is never thrown away |
| brand            | the real WHITE logo file and the headline on the photo (`renderPhotoSquare`, 1000x1000)                                                                                                                                                       |
| validate / draft | as the Instagram square: an UNPUBLISHED draft in Social Posts                                                                                                                                                                                 |

Before queueing, `POST /studio` refuses with: `AUTOMATION_OFF`,
`PENDING_CONFIGURATION` (OpenAI off / no key / cap reached, with
`details.problems`), `BUDGET_EXCEEDED` (estimate > remaining), `DAILY_LIMIT`,
`QUEUE_FULL` (5 studio jobs waiting). The CRM sends one `requestId` per
press; the same id again returns the queued job (`created: false`).

Queue actions:

- **Retry** (failed / missed) and **Run now**: the normal `/jobs/:key`
  actions. A retry of the image step reuses a picture already paid for.
- **Cancel**: `/jobs/:key/skip` (studio jobs may be cancelled while waiting).
- **Requeue** `POST /studio/:key/requeue {mode, requestId}` on a finished
  job makes a NEW job: `same_concept` keeps Claude's concept (only the
  picture is made again), `new_concept` asks Claude again. Each is one paid
  picture.

## Creative system v2

Instagram, festival and Image studio pictures follow the creative system in
[SOCIAL_CREATIVE.md](SOCIAL_CREATIVE.md): Claude's creative direction, catalogue
photos as references (`edit`), a Claude visual check before a picture is used
and up to `social.creative.maxImageTries` paid pictures per job, each through
this service's budget and ledger.

## Not built yet

- MCP tools for paid generation (generate / edit / usage / status): needs a
  decision on which scope may spend money.
- Image studio extras: editing the concept before the picture, reference
  uploads, portrait/story sizes, a calendar.
- Product compositing (genuine product photo pasted on a generated
  background) and portrait / story / reel creatives in the pipeline; the
  formats and the edit endpoint exist, the stages still make squares.
- Publishing JPEG copy for non-square formats (squares are already JPEG).
- A client for the Spasta / Aureon worker (not in this workspace).
