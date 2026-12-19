# Content Calendar

CRM: Blog Automation → **Calendar**. One place to see past content, the work
running now, what the schedule will make next and what it costs.

The calendar is a **read model**. It keeps no records of its own. It reads:

| Data | Source |
| --- | --- |
| Blog slot, Instagram, festival, banner and studio jobs | `content_jobs`, the dispatcher's queue |
| Pictures, Reels, Stories and Threads posts | social posts (`publishSchedule`, `story`, `threads`, `publishedAt`) |
| Manual blogs | `AquaBlog` (`generatedBy` staff) |
| Festivals | `settings.festivals` |
| Paid picture costs | `content_image_generations` (ledger) and `content_image_budget` |
| Future jobs | projected from `settings.slots`, `settings.instagram`, `settings.festivals` |

Nothing is created, generated or paid for because an item is shown.

## Projections (`src/content/calendar/forecast.js`)

`projectOccurrences(settings, { from, to, now, existingKeys })` works out what
the dispatcher would plan. It uses the same job keys as the dispatcher:

- `${date}:${slot}` for blogs
- `${date}:ig-${slot}` for the Instagram post
- `${date}:fest-<name>` for festivals

A key that already exists in `content_jobs` is left out, so a projection turns
into the real job and never shows twice. Occurrences whose deadline has
passed are not projected.

Instagram items carry the suggested publish time (`social.publishTimes`).
They are labelled `suggested`, because a person still approves and schedules
every post.

### Certainty

| Value | Meaning |
| --- | --- |
| `projected` | From the schedule; no record yet |
| `confirmed` | A planned job, or an approved post scheduled to go out |
| `queued` | A job being made |
| `pending_approval` | Made; waiting for a person |
| `unscheduled` | Approved, or a draft blog, with no publish time |
| `done` | Finished, published, failed, skipped or rejected |

### Pipeline labels

These are display labels mapped from existing statuses. No new states are stored.

| Label | Content job | Social post |
| --- | --- | --- |
| Planned | (projection) | – |
| Scheduled | `planned` before `prepareAt`, `buffer` | – |
| Generating | `planned` (due), `text_ready`, `image_raw` | – |
| Rendering | – | Reel render `queued` / `rendering` |
| Validating | `image_branded`, `ready` | – |
| Awaiting approval | `drafted` | `draft` |
| Approved | – | `approved` |
| Publishing | – | `publishing` |
| Published | – | `published` |
| Failed | `missed`, `failed:*` | `publishSchedule.state` `failed` |
| Cancelled | `skipped` | `rejected` |

## Festivals

Each entry in `settings.festivals.list` may now also have these fields:

- **`category`**: one of `national`, `hindu`, `telangana`, `andhra_pradesh`, `religious`, `international`, `business`, `custom`.
- **`recurrence`**:
  - `fixed` repeats on the same month and day every year (Republic Day, Christmas, Telangana Formation Day).
  - `once` uses only the stored date. This is the default, and every older entry is `once`.
  - Lunar festivals stay `once` with a date entered for each year. A Gregorian rule is never applied to them. The Overview lists enabled lunar festivals that have no future date (`needsDate`).
- **`leadDays`** and **`postAt`**: overrides of the global values, used by the dispatcher.
- **`style`**: a creative style, added to the note Claude gets ("Creative style: …").
- **`dateSource`**: where the date was checked.

Approval is always required. Format (single picture or Reel), audio and platforms follow Settings → Social media for every festival.

## Costs

`estimateFor(settings, kind)` gives the expected and maximum USD for one occurrence. It uses `estimateImageCost` with the configured model and quality:

- **Blog**: one banner picture when OpenAI is on for blog banners. Otherwise $0 (Claude SVG).
- **Instagram**:
  - The expected cost is one photo. Catalogue references are counted when they are on.
  - The maximum adds the retries a picture check may cause (`maxImageTries`).
  - The maximum also adds own photos for value slides (`slides.extraPictures`).
  - The cost is $0 when the blog picture is reused.
- **Festival**: one photo when OpenAI is on for festivals.

Claude, Gemini, FFmpeg rendering and Aureon audio have **no recorded cost**. They are listed as `unavailable` and never counted as $0.

Real jobs take their cost from the ledger rows with their `jobKey`:

- `actualUsd`: from OpenAI's `usage`
- `settledEstimateUsd`: settled at the estimate when billing was unknown
- `reservedUsd`: requests in flight

Budget forecasting adds two things, each counted once:

- the projected occurrences
- the real jobs that have not reached their picture step (`planned`, `text_ready`)

Amounts are in USD. No INR figure is shown, because no reliable exchange rate is configured.

### Limits

`imageGeneration.budget` keeps its existing limits:

- `capUsd`: the lifetime cap on the prepaid credit (atomic reserve)
- `dailyLimit`: the number of pictures per day

It gains two optional limits:

- **`weeklyUsd`**: Monday–Sunday in the business time zone
- **`monthlyUsd`**: the calendar month

Before each paid picture, `images/service.js` sums the period's ledger rows: settled costs plus estimates in flight. The request is refused with `WEEKLY_LIMIT` or `MONTHLY_LIMIT` before anything is sent. The cap and the daily limit stay the atomic guard.

Nothing is downgraded silently: model, quality, slide count and frequency stay as set. Publishing never checks the image budget, so a post whose pictures are already made still publishes.

The budget view shows these alerts:

- 80 % and 95 % of each limit
- planned pictures that would pass a limit
- the day the cap would run out at the planned rate (`exhaustsOn`)
- today's picture count used up
- uncertain (maybe billed) requests

## API (`/v1/crm/content-automation`)

| Method and path | Permission | What it does |
| --- | --- | --- |
| `GET /calendar?from&to&types&platforms&stages&certainty&source&festival&campaign&provider&approval&q&limit&offset` | settings.read | Items in a range (at most 120 days). Also returns counts and festival markers |
| `GET /calendar/overview` | settings.read | Today, running, upcoming publishing, awaiting approval, failed (7 days), festivals (60 days), budget |
| `GET /calendar/budget?from&to&horizonDays` | settings.read | Ledger breakdowns, periods, limits, forecast and alerts |
| `GET /calendar/forecast?days` or `?from&to` (`&assumeEnabled=1`: as if automation were on) | settings.read | Counts and costs of projected occurrences (up to 366 days); nothing is saved |
| `GET /calendar/history?page&limit&…filters` | settings.read | Finished jobs and posts, newest first, with execution history |
| `GET /calendar/festivals?days` | settings.read | Upcoming festivals with their greeting job, if made |
| `POST /calendar/occurrences/skip {date, slot}` | settings.manage | Skip one occurrence. See the note below |
| `POST /calendar/occurrences/restore {date, slot}` | settings.manage | Undo a calendar skip that never started. The row is removed, so the dispatcher plans it again |
| `POST /calendar/occurrences/move {date, slot, prepareAt, draftBy}` | settings.manage | Move one blog slot occurrence. The job is pinned (`timesPinned`), so slot setting changes no longer move or drop it |

How skip works:

- An untouched planned job becomes `skipped`.
- A projected occurrence gets its job row now, already `skipped`. The dispatcher only inserts missing keys, so it never makes the item.

The calendar has no copies of other actions. These all use their existing endpoints:

- approve, reject and publish
- schedule and reschedule a post
- retry, run now, and skip on a started job
- the Image studio
- the settings ("all future occurrences")

The CRM drawer reuses the Social Posts review drawer and the job details drawer.

## Indexes added

| Collection | Index | Used for |
| --- | --- | --- |
| `content_jobs` | `{status, finishedAt}` | History |
| social posts | `publishSchedule.at` | Range queries |
| social posts | `publishedAt` | Range queries |
| social posts | `createdAt` | Range queries |
| `content_image_generations` | `day` | Budget periods |
| `content_image_generations` | `jobKey` | Per-job costs |

## Limitations

- Claude token usage is not stored, so Claude costs show as unavailable.
- There is no LinkedIn integration, and Facebook is a stored target only. The calendar shows Facebook only where a post lists it.
- The weekly and monthly limits are read from the ledger just before the atomic reserve. Two paid requests at the very same moment could pass a period limit by one picture. The cap and the daily limit cannot be passed.
- Duplicating a campaign works through the Image studio (requeue "same concept" / "new concept"). Blog-made posts have no duplicate action.
- Single-occurrence time changes are for blog slots. Instagram posts follow their blog. Festival times are set per festival.
