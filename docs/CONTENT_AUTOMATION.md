# Content automation (automated blog drafts)

Builds blog drafts with a branded banner on a schedule (default 08:00, 12:00
and 17:00 IST) and saves them as **unpublished drafts**. Staff review and
publish them in the CRM (Products → Blogs). The pipeline never publishes.
Instagram is out of scope for now; code is laid out under `src/content/` with
`channels/blog` as the only channel.

Status: **Phase 5 (watchdog, nightly spare posts, daily summary)**, plus
the read-only CRM slot board. Phase 6 adds CRM actions (retry, skip).

## Settings and credentials

Everything is stored in the existing encrypted `aqua-env` collection
([RUNTIME_CONFIG.md](RUNTIME_CONFIG.md)); no new environment variables.

| Setting / credential                   | aqua-env key                    | Secret | Notes                                                                      |
| -------------------------------------- | ------------------------------- | ------ | -------------------------------------------------------------------------- |
| Settings object (`content_automation`) | `CONTENT_AUTOMATION`            | no     | JSON; merged over defaults in `src/content/settings.js`                    |
| `anthropic_api_key`                    | `CONTENT_ANTHROPIC_API_KEY`     | yes    | Claude API                                                                 |
| `anthropic_model`                      | `CONTENT_ANTHROPIC_MODEL`       | no     | Defaults to `claude-haiku-5-5`                                             |
| `cloudflare_account_id`                | `CONTENT_CLOUDFLARE_ACCOUNT_ID` | yes    | 32 hex characters                                                          |
| `cloudflare_api_token`                 | `CONTENT_CLOUDFLARE_API_TOKEN`  | yes    | Needs Workers AI permission                                                |
| `gemini_api_key`                       | `GEMINI_KEY`                    | yes    | Existing shared key; read-only here, managed in CRM Settings → Environment |
| `openai_api_key`                       | `CONTENT_OPENAI_API_KEY`        | yes    | Image generation only ([IMAGE_GENERATION.md](IMAGE_GENERATION.md))         |
| `discord_webhook`                      | `CONTENT_DISCORD_WEBHOOK`       | yes    | Must be a `https://discord.com/api/webhooks/…` URL                         |

Pipeline code reads only through the settings service
(`src/content/settings.js`): `getContentSettings()`, `getSecret(name)`,
`invalidate()`, `onChange(listener)`. Values are decrypted straight from the
database (never from `process.env`), cached for 60 s, and every write through
the service invalidates the cache and notifies listeners. Writes go through
`aquaEnvStore.set`, so values are encrypted exactly like other aqua-env
entries (and, as for any aqua-env write, also applied to `process.env` on the
instance that handled the request; the pipeline does not use that copy).

Settings fields (defaults in `DEFAULT_SETTINGS`): `enabled`, `timezone`,
`slots[] {name, prepareAt, draftBy}` (1-6, prepareAt before draftBy, unique
names), `dedupe {topicCooldownDays, titleSimilarity, embeddingSimilarity,
embeddingModel}`, `bufferTarget` (0-20), `images {mode: svg|illustration,
providerOrder, cloudflareModel, geminiModel, logo {originalUrl, whiteUrl,
widthPercent 15-20, clearSpaceRatio ≥ 0.25}}`, `alerts
{discordWebhookSecretKey}`, `links {crmDraftUrl}` (https, contains `{id}`, or
empty), `instagram`, `festivals`, `imageGeneration` (paid images: OpenAI GPT
Image 2.6, off by default, budget cap; see
[IMAGE_GENERATION.md](IMAGE_GENERATION.md)). Unknown keys are rejected.

## CRM API (`/v1/crm/content-automation`)

| Method | Path                        | Permission        | Purpose                                                               |
| ------ | --------------------------- | ----------------- | --------------------------------------------------------------------- |
| GET    | `/settings`                 | `settings.read`   | Settings + credential status (masked `••••last4`)                     |
| PUT    | `/settings`                 | `settings.manage` | Partial update (`{ settings: {...} }`); objects merge, arrays replace |
| PUT    | `/secrets/:name`            | `settings.manage` | Store a credential (write-only) `{ value }`                           |
| DELETE | `/secrets/:name`            | `settings.manage` | Remove a credential                                                   |
| POST   | `/providers/:provider/test` | `settings.manage` | One tiny real call; always 200 with `data.ok`                         |

Errors: `{ success: false, code, message, details? }`. `SETTINGS_INVALID`
(400) carries `details` as `{ "slots.0.prepareAt": "message" }`. Other codes:
`INVALID_VALUE`, `UNKNOWN_SECRET`, `SHARED_SECRET` (409, GEMINI_KEY),
`UNKNOWN_PROVIDER`, `ENCRYPTION_KEY_MISSING` (503), `SETTINGS_UNREADABLE` /
`SECRET_UNREADABLE` (500). The audit log records names only, never values.

Provider tests (`src/content/providers/`):

- `anthropic`: Messages request, 256 max tokens, effort low, no retries, with
  the stored model (official `@anthropic-ai/sdk`).
- `cloudflare`: one short embedding with the configured embedding model.
- `gemini`: reads the configured image model's metadata (no generation).
- `openai`: reads the GPT Image model record(s) with the key (no generation;
  `npm run images:smoke` makes the one real test image).
- `discord`: posts a test message (`allowed_mentions` empty, no pings).

## Timeouts

`src/content/lib/timeout.js`: `withTimeout(promise, ms, label)` rejects with
`TimeoutError` (`code: "TIMEOUT"`); `fetchWithTimeout(url, opts, ms, label)`
uses `AbortSignal.timeout` and keeps a caller abort distinct. `LIMITS`: Claude
90 s, Cloudflare 60 s, Gemini 90 s, internal 30 s, Discord 15 s; stages plan 150 s, write
180 s (the article call itself 150 s), image 300 s, brand 60 s, validate 30 s, draft
120 s; whole job 20 min.

## Queue and scheduling

Runs on the existing DB scheduler (`src/services/scheduler`), next to the
other built-in jobs, which are unchanged. One built-in job, `content-automation`
(action `content.dispatch`, cron `*/5 * * * *`, timeout 1500 s), is seeded
**off**. The Content Automation screen's on/off switch turns it on and off
(`src/content/schedulerSync.js`, run at startup and on every settings save);
it also appears in the CRM Jobs tab.

Each run (`src/content/dispatcher.js`):

1. Plans today's and tomorrow's slots (time zone from settings, default
   Asia/Kolkata) as `content_jobs` rows, key `${date}:${slot}`, unique on
   (date, slot). Slots whose `draftBy` has passed are skipped. Jobs never
   picked up follow edited slot times; jobs for removed slots are deleted.
   Turning automation off deletes untouched jobs.
2. Marks jobs past `draftBy` as `missed` (event hook for Phase 5 alerts).
3. Claims due jobs (`prepareAt` reached, `draftBy` not reached, backoff
   over, no lease) one at a time, earliest `draftBy` first: concurrency 1.

The runner (`src/content/runner.js`) moves a job forward one step at a time:

| Step     | From            | Stages      | To              |
| -------- | --------------- | ----------- | --------------- |
| Text     | `planned`       | plan, write | `text_ready`    |
| Banner   | `text_ready`    | image       | `image_raw`     |
| Branding | `image_raw`     | brand       | `image_branded` |
| Checks   | `image_branded` | validate    | `ready`         |
| Draft    | `ready`         | draft       | `drafted`       |

- A step's final output and its status change are written in one MongoDB
  transaction (when the server is a replica set, which Atlas is), and only if
  the job is still in `from` and leased to this worker; otherwise the step is
  rolled back. Without transactions the outputs are idempotent upserts written
  first, so a crash only means the step is committed on the next run.
- A stage with a saved output is never run again; restarts resume.
- Failures: 3 attempts per step, 60 s then 120 s apart, then
  `failed:<stage>`. An error with `retryable: false` fails at once.
- `draftBy` stops the job (it becomes `missed`); a shutdown stops it at the
  next safe point without using an attempt.
- Other statuses: `buffer` (spare finished content, Phase 5).

Collections: `content_jobs` (queue, lease `lockedBy/lockUntil`, last 50
history entries), `content_outputs` (one per job and stage),
`content_assets` (raw and branded image per job; files live in Cloudinary),
`content_topics` (topic pool with cooldown), `blogs_index` (duplicate
check data). Models in `src/models/content/`; indexes are created by
Mongoose on startup; no migration.

Graceful shutdown (`index.js`): on SIGTERM/SIGINT the scheduler stops
polling, signals running jobs (`signal` passed to every action; only content
automation uses it) and waits up to 20 s before exiting. In production pm2
and `docker rm -f` currently kill the process sooner; an interrupted content
job resumes from its last saved stage.

## Topic mix (`settings.topicMix`)

Steers each day's blog topics by product. Code:
`src/content/channels/blog/topicMix.js`, used by the plan stage.

- Default: `enabled` true, two groups: `softeners-filters` (water softeners,
  sand filters, iron filters; weight 70) and `ro` (RO purifiers; weight 30).
  Each group has `id`, `label`, `weight` (0–100), `brief` (told to Claude,
  max 300) and `keywords` (max 30). 1–6 groups, unique ids, at least one
  weight above 0.
- Slots: counts per group by largest remainder over the slot count, spread
  with smooth weighted round robin. 70/30 over morning/afternoon/evening is
  softeners-filters, ro, softeners-filters. The same rule runs in the CRM
  preview (`src/utils/topicMix.ts`).
- Spare posts (`buffer-N`): the group furthest below its share over topics
  used in the last 30 days (`recentTopics`).
- The plan stage reserves only topics of that focus: `focus` equals the
  group id, or a topic with no focus whose title, keyword or cluster has a
  whole-word, case-insensitive keyword match. When the pool has none, Claude is
  asked for topics within the focus (the prompt names the label and brief),
  and new topics are saved with `focus`. If there is still no usable topic,
  the slot uses any topic and the job history notes it, so a slot never
  goes without a blog because of the mix.
- `outputs.plan.focus` records the focus used; the slot board sends
  `job.focus` and `topicMix: {groups, plan}` (null when the mix is off).
- Mix missing or off: unchanged behaviour (no focus filter).

## Stages (blog channel)

Code: `src/content/channels/blog/` (`stages.js`, `prompts.js`, `seo.js`,
`repo.js`, `deps.js`). Claude calls use structured outputs
(`output_config.format` from a zod schema) with the stored model
(`claude-haiku-5-5` by default) and no SDK retries; the runner retries the
stage. Small overruns in a reply are repaired before validation
(`providers/structuredRepair.js`): a short text field (limit up to 300
characters) is cut at a word boundary and extra list items are dropped; the
write step notes "shortened to fit: …". Anything else (article HTML, slug,
too-short text) still fails as `INVALID_OUTPUT` and retries. Errors that retrying cannot fix (missing or invalid key, unknown
model, missing fonts, failed final validation) fail the step at once.

| Stage    | Does                                                                                                                                                                                                                                                                                                                   | Saves                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| plan     | Refreshes `blogs_index` from all blogs (titles, trigrams; embeddings when Cloudflare is set), reserves the least-used free topic, asks Claude for 10 new topics when the pool is empty, blocks topics that duplicate an existing blog                                                                                  | topic, nearest existing titles; `job.topic`   |
| write    | Claude writes the article in the existing blog format (same payload as `src/jobs/aiBlogDrafts.js`: HTML body, meta description, keywords, tags, category ids) plus banner text and alt text; duplicate check (title trigrams, embedding, slug: a taken slug gets a suffix); SEO checks                                 | blog payload (`status: "draft"`), banner text |
| image    | Raw illustration, no text or logo. `svg` mode: Claude draws an SVG, sanitized (allow-list, no text/scripts/links). `illustration` mode: providers in the configured order (Cloudflare Flux, Gemini), then SVG. Rasterized to 1024×1024 PNG, uploaded to Cloudinary `aquakart/content/raw/<sha256>`                     | `content_assets` raw                          |
| brand    | 1920×1080 WebP banner with sharp: the real logo file (16% width by default, clear space ≥ ¼ logo height, top-left reserved zone), eyebrow/headline/subline in Inter and Playfair Display, illustration on the right. Layout is checked so nothing enters the logo zone. Uploaded to `aquakart/content/banner/<sha256>` | `content_assets` branded                      |
| validate | Re-runs the SEO checks and checks the banner (size, Cloudinary URL, logo zone); any failure fails the job                                                                                                                                                                                                              | check list and warnings                       |

Link suggestions: besides the primary category, subcategory and product, the write step may suggest up to 4 more products and 3 more subcategories (ids checked against the catalogue; the primary and unknown ids are dropped). They are saved on the draft as `linkSuggestions` (hidden, `select: false`) and never applied: staff approve a suggestion by adding it as a real link (MCP `aquakart_update_blog` lists, or the CRM once Phase E ships).

SEO checks (`seo.js`): draft status, title 40-65 characters (50-60 ideal),
keyword in title/slug/meta/first 100 words/a `<h2>`, meta 120-160
characters, at least 1000 words, at least 4 `<h2>`, an FAQs section, a list,
no `<h1>`/images/scripts, at least one internal link to aquakart.co.in and no
external links, 8-12 keywords, tags, banner alt text, brand.

Fonts: `assets/fonts/` holds Playfair Display Bold and Inter
Regular/SemiBold/Bold (SIL Open Font License, licence files alongside). sharp
renders text from these files directly; the Docker image also installs
`fontconfig`, copies them to `/usr/share/fonts/aquakart` and fails the build
if `fc-list` cannot see them. The brand stage checks the files exist and
reports what `fc-list` sees.

Image files never stay on the server disk (it is replaced on every deploy);
raw and banner images are uploaded with the existing MCP Cloudinary uploader
(public id from the image hash, overwrite off, so retries never duplicate).
Downloads (logo, raw image) only accept `res.cloudinary.com`.

## Draft step, buffer fallback, alerts

`draft` (`stages.js` `draftStage`) uses the existing MCP blog tools through a
narrow facade (`channels/blog/deps.js` `createDraftFacade`: upload, create,
attach, read only; client `content-automation`, scopes `blogs:write` and
`media:upload`, no `blogs:publish`):

1. Banner bytes (from Cloudinary) → `uploadImage` (McpMedia, `Blogs/mcp_<sha>`).
2. `createBlog` → always `status: "draft"`, contentHash-protected.
3. `attachImage` with `applyBrandLogo: false` (the banner already has the logo).
4. Read back: status draft, same title, exactly that banner, ≥ 900 words.
   Any failure deletes the draft (only an unpublished draft whose
   `integration.clientId` is `content-automation`) and the step retries with
   new idempotency keys. A draft left by a crashed attempt is adopted.
5. The topic is marked used.

Errors that cannot succeed on retry (duplicate title, validation) fail the
job at once. Otherwise the step retries until `draftBy`.

Buffer fallback: when a slot job fails or misses `draftBy`, the oldest
finished spare job (`kind: "buffer"`, `status: "buffer"`) becomes `ready` with
a 2-hour window, `fillsSlot` = the slot key, and is drafted; the slot job gets
`filledBy`. Spare jobs are produced by Phase 5.

Alerts (`src/content/alerts.js`): Discord messages for drafted (with the
CRM link from `links.crmDraftUrl`), failed, missed and buffer used. Nothing
is sent without a webhook. Alert errors never break a run.

## Watchdog, spare posts, daily summary

Three more built-in scheduler jobs, seeded off and switched together with
`content-automation` by the Content Automation on/off setting
(`CONTENT_SCHEDULER_KEYS` in `src/content/schedulerSync.js`). Production
wiring: `src/content/maintenance.js` (loaded lazily by the actions).

| Job key                 | Action                  | Default cron   | Does                                                                                                                                                                                                                                                                                           |
| ----------------------- | ----------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `content-watchdog`      | `content.watchdog`      | `*/10 * * * *` | `src/content/watchdog.js`. Checks: blog job missing/off/not run for 20 min/last run failed; Anthropic key missing; slots not ready 30 min before `draftBy`; due jobs with no progress for 45 min; no spare posts (info); hourly Cloudinary usage ≥ 85% and server disk < 500 MB. Only reports. |
| `content-buffer-refill` | `content.buffer_refill` | `0 1 * * *`    | `src/content/bufferRefill.js`. Creates buffer jobs (`<date>:buffer-<n>`, 18 h window) until spares ready + in progress reach `bufferTarget`.                                                                                                                                                   |
| `content-daily-summary` | `content.daily_summary` | `0 18 * * *`   | `src/content/dailySummary.js`. Discord message: each slot's result, drafts with CRM links, spares used, spares ready.                                                                                                                                                                          |

Watchdog findings are saved in `content_watchdog` (`last_run`) and shown on
the slot board; Discord gets each non-info finding at most once every 6 hours
(`alert:<key>` rows). Spare jobs run through the normal pipeline (slots
first: earlier `draftBy`) and stop at `buffer` instead of `draft`; their
topic is marked used then, so no other job writes it meanwhile. Each run of
the dispatcher and watchdog logs one JSON line (`scope: "content-automation"`).

## Slot board API

`GET /v1/crm/content-automation/jobs?date=YYYY-MM-DD` (`settings.read`,
default today in the settings time zone; `INVALID_DATE` 400): the day's slot
jobs and the spare posts, each with status, progress (0-5), times, attempts,
next retry, last error, topic, title, word count, warnings, image provider,
raw/banner URLs, draft id/admin URL, `fillsSlot`/`filledBy` and the last 10
history entries (`src/content/board.js`), plus `health`: `dispatcher` and
`watchdogJob` (each scheduled job's enabled flag, last run/status/error, next
run) and `watchdog` (latest findings and the hourly storage reading:
Cloudinary % used, free disk bytes). Read-only.

## Job actions (phase 6)

`src/content/jobActions.js`, used by the CRM slot board. Each write is a
conditional `updateOne` on the job's current status and a free lease, and
the CRM sends the status it showed (`{ status }`); if the job moved on, the
answer is 409 `JOB_CHANGED`. Nothing here creates or publishes a blog.

- `GET /jobs/:key` (`settings.read`): the job in full: plan, article (HTML,
  meta, keywords, model, token usage), illustration, banner, validation
  checks, draft, up to 50 history entries, and `actions` (which of
  retry/skip/runNow fit now). 404 `JOB_NOT_FOUND`.
- `POST /jobs/:key/retry` (`settings.manage`): a `failed:<stage>`,
  `missed` or `skipped` job goes back to the step it stopped at
  (`failed:validate` restarts at the article, since validating the same
  content would fail again), attempts reset. If its deadline has passed or is
  under 30 min away it moves 2 h ahead. Refused with `ALREADY_FILLED` when a
  spare post took the slot (that would make two drafts), `AUTOMATION_OFF`,
  `NOT_RETRYABLE`, `JOB_RUNNING`. Starts the blog job straight away.
- `POST /jobs/:key/skip` (`settings.manage`): an unfinished slot job (not a
  spare, not leased) becomes `skipped` (terminal: not drafted, no spare post
  used, not marked missed). Retry resumes it. A reserved topic frees itself
  after the normal stale-reservation time.
- `POST /jobs/:key/run-now` (`settings.manage`): an unfinished job's prepare
  time and retry wait are cleared and the blog job is started now
  (`AUTOMATION_OFF`, `NOT_RUNNABLE`).
- `POST /run/watchdog` and `POST /run/dispatcher` (`settings.manage`): run
  the watchdog check or the blog job now through the scheduler's
  `runJobNow` (`{ started, reason }`; `already_running` when it is).

Actions are audited (`content_automation.job.retry|skip|run_now`,
`content_automation.run`). The daily summary lists skipped slots.

## Banners for existing drafts

Drafts without a title image (for example the older Gemini "AI blog drafts")
can get a Claude banner through the same queue: channel `blog_banner`, job
kind `banner`, key `<date>:banner-<blogId>`, `blog` set to the draft
(`src/content/channels/blog/bannerStages.js`, `src/content/banners.js`).

- plan: loads the blog; stops for good (`NOT_A_DRAFT`, `ALREADY_HAS_IMAGE`,
  `BLOG_NOT_FOUND`) unless it is a draft without a title image.
- write: Claude (the configured model, effort low) writes only the banner
  text, scene and alt text from the title, meta description and the first
  1,500 characters. The article is not changed.
- image and brand: the same steps as slots (SVG by Claude by default; the
  real logo file, never redrawn).
- validate: banner stored, 1920×1080, logo zone; the blog still needs it.
- draft: uploads and attaches the banner (`applyBrandLogo: false`) and reads
  it back. It never creates, deletes or publishes a blog; the blog tools also
  refuse to change a live blog's image without `blogs:publish`, which the
  pipeline never has.

`GET /banners/candidates` (`settings.read`, `page`, `limit` ≤ 100) lists
image-less drafts newest first with any running banner job. `POST /banners`
(`settings.manage`, `{ blogIds }`, at most 50) queues one job per draft and
starts the blog job; drafts that are live, already have an image, are
queued, or had a job today are skipped with a reason (retry today's from the
slot board). Banner jobs get a 24 h deadline and run after the day's slots
(the queue takes the earliest deadline first). The slot board lists them
under `banners.jobs`; they are never filled by spare posts and the watchdog's
"at risk" check ignores them. Alerts say "Banner added to draft".

### Published blogs

Staff can also pick **published** blogs without a title image (CRM drawer,
"Published" list, after ticking that they understand the blogs are live).
`GET /banners/candidates?status=published` lists them (old blogs without a
status count as published); `POST /banners` queues them only with
`allowPublished: true` (otherwise skipped as `is_published`) and sets
`liveBlog: true` on the job. Without that flag every banner step refuses a
live blog (`NOT_A_DRAFT`, no retry). The attach step for a live blog uses
`deps.liveImages` (`createLiveImageFacade`): the blog tools only let a
client change a live blog's image with `blogs:publish`, so it carries that
scope but exposes only upload, attach and read (no create, publish,
unpublish, edit or delete). The read-back requires the status unchanged;
only the title image and alt text change. Nothing triggers a site
revalidation; the storefront shows the banner on its next refresh.

## Instagram square drafts

After each slot's blog draft is saved (or the spare post that replaced the
slot), the dispatcher queues one job `<date>:ig-<slot>` (channel
`instagram_square`, kind `social`, `sourceJob` = the slot/spare job, 12 h
deadline) while `settings.instagram.squareDrafts` is on (default on; CRM
Settings). Stages (`src/content/channels/instagram/stages.js`):

- plan: loads the source job (must be `drafted`) and reuses its banner text
  (eyebrow, headline, subline) and illustration; stops for good otherwise.
- write: Claude (configured model, effort low) writes the caption (first
  line hook, a couple of tips, a call to action, 5-10 hashtags, no links,
  prices or claims) and alt text; a caption Instagram would refuse
  (`validateCaption`: 2,200 characters, 30 hashtags, 20 mentions, no HTML)
  is retried.
- image (since 2026-12-09 the photo comes from OpenAI GPT Image 2.6 when
  `imageGeneration` is on; Gemini only when chosen and switched on; one paid
  try, no re-roll; see [IMAGE_GENERATION.md](IMAGE_GENERATION.md)). The
  original description: depends on `settings.instagram.imageSource`:
  - `gemini_photo` (default): the write step also has Claude describe ONE
    photo-realistic scene, different from the last 20 Instagram scenes
    (listed in the prompt; a scene ≥ 60 % alike by trigrams is retried as
    `DUPLICATE_SCENE`). Gemini (`settings.instagram.photoModel`, default
    `gemini-2.5-flash-image` = Nano Banana, key `GEMINI_KEY`) makes the
    photo (`src/content/lib/photo.js`). Its 64-bit difference hash is
    compared with Instagram pictures from the last 180 days (image-stage
    outputs with `data.hash`); a picture closer than 10 bits is asked again
    with a different angle, up to 3 times (`DUPLICATE_IMAGE` after that).
    Uploaded to `aquakart/content/photo/<sha>`. If Gemini still fails on the
    last attempt, the slot's illustration is used and validate records a
    warning.
  - `blog_illustration`: the slot's illustration, reused.
- brand: photo → `renderPhotoSquare`: the photo fills 1000x1000, a dark scrim
  top-left carries the WHITE logo file (`images.logo.whiteUrl`) in its
  reserved zone, white text on a navy scrim at the bottom. Illustration →
  `renderSquareBanner`: same colours and fonts as the blog banner, the
  original logo file top-left, text below, illustration under it. Both
  uploaded to `aquakart/content/square/<sha>`.
- validate (`squareCheckStage`): size, logo zone, caption rules.
- draft: stores the image through the blog media pipeline and creates an
  Instagram post draft with the existing social tools
  (`createSocialDraftFacade`: create and read drafts only, client
  `content-automation`), `scheduledFor` = the slot's draft time. The draft
  waits in CRM → Social Posts; staff approve and publish it there. Nothing in
  `src/content` can review or publish a social post (guard test).

The board lists these jobs under `social.jobs` (`socialPostId` on each);
alerts say "Instagram post ready for approval".

## Festival greeting drafts

`settings.festivals` (`enabled`, `leadDays` 1-7, `postAt` HH:MM, `list` of
`{ name, date YYYY-MM-DD, enabled, note? }`, edited in CRM Settings; seeded
with Christmas 2026 to Diwali 2027; lunar dates must be checked each year).
Each dispatch (`syncFestivals`) creates one job `<date>:fest-<name>`
(channel `instagram_festival`, kind `social`, `festival` on the job) for
each enabled festival from `leadDays` before its date until `postAt` on the
day (the draft deadline and the post's `scheduledFor`). The unique
(date, slot) key means one greeting per festival and date; the same name
twice on a date is refused by settings validation. Stages: plan (festival,
recent scenes) → write (Claude: eyebrow, headline e.g. "Happy Diwali",
subline, scene, caption, alt text; respectful, no deities or religious
figures, no sales pitch; scene duplicate check) → image (Gemini photo with
the picture duplicate check; no fallback, so failures retry and then alert)
→ brand (photo square) → validate → draft (post title "<Festival> <year>
greeting", origin `festival`). The board shows running festival jobs on
any date.

## Tests

`test/contentTimeout.test.js`, `test/contentSettings.test.js`,
`test/contentProviders.test.js` (no real network; fake model, clients and
fetch from `test/support/contentFakes.js`). `test/contentQueue.test.js`
(planning, steps, retries, rollback, resume, missed, shutdown, CRM switch,
and a check that no content code can publish) and
`test/contentMongoStore.test.js` (query shapes), using the in-memory store in
`test/support/contentQueueFakes.js`. `test/contentBlogStages.test.js`
(dedupe, SVG sanitizer, SEO checks, banner layout and a real sharp render,
font check, each stage with fakes, Claude/Gemini request shapes, and a job
run from plan to ready) with fakes in `test/support/contentBlogFakes.js`. `test/contentDraft.test.js`
(draft step against the real blog tools with their in-memory store, rollback,
adoption, no publish, alerts, buffer fallback, slot board).
`test/contentJobActions.test.js` (retry/resume/skip/run now: conditional
writes, refusals, deadline move, detail view).
`test/contentWatchdog.test.js` (watchdog findings and alert throttling,
storage checks, nightly refill, spare jobs stopping at buffer, daily summary,
switching all four jobs).
