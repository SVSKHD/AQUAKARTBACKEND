# Multi-slide educational Reels

Automated blog Reels can be made of 2 (default) or 3 slides instead of one
picture. Slide 1 asks the topic's question and answers it right underneath;
slides 2–3 give 2–3 practical points from the blog and a quiet CTA. The app
draws every word and the logo; GPT Image only makes photographs; FFmpeg makes
all movement. The single-picture Reel stays available and is the fallback.

## Who does what

| Part                                                                                                    | Made by                                                                                                            |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Slide words (eyebrow, headline, answer / points, CTA) and each value slide's picture choice             | Claude (`slideTextSchema`, `src/content/channels/instagram/prompts.js`)                                            |
| Photographs                                                                                             | GPT Image (slide 1's checked photo; optionally one more for a value slide)                                         |
| Close-ups and crops                                                                                     | sharp, cut from slide 1's photo (free)                                                                             |
| Typography, palette, layout, the real logo                                                              | `composeEditorialLayers` (`src/content/creative/editorial.js`), `composeSlides` (`src/content/creative/slides.js`) |
| Crossfade / fade through dark / gentle slide / cut, slow zoom, parallax, text entrance, stationary logo | FFmpeg (`buildSlideshowArgs`, `src/social/reels/ffmpeg.js`)                                                        |

No AI-made typography, logo, watermark or video. The logo is the configured
white logo file (`images.logo.whiteUrl`), resized with its proportions and
overlaid last in FFmpeg at slide 1's position on every frame, so it never
moves or fades.

## Pipeline (blog → Instagram, `instagram_square`)

1. **plan**: when `social.reels.automatic`, `social.creative.editorial` and
   `social.reels.slides.enabled` are on, the plan carries `slides.count`, the
   blog's summary, key highlights and the first 2,500 characters of its text
   (HTML removed).
2. **write**: one Claude call returns the caption, the creative direction and
   the slide words. CTAs that promise anything (digits, %, ₹, free, offer,
   discount, sale, guarantee…) are replaced by "More on aquakart.co.in"; the
   last slide always ends with that quiet CTA.
3. **image**: slide 1 uses the checked GPT photo. Each value slide gets, in
   order of cost:
   - `detail`: a 2:3 close-up of slide 1's photo around the detail the check
     located (free);
   - `photo`: its own GPT photo under its own ledger key
     (`<job>:slide<N>-image:v0`), checked once by Claude; only when
     `extraPictures` is on and Claude gave a scene; budget and daily limit
     apply;
   - `reuse`: a wider crop of slide 1's photo (free), also when the extra
     photo is refused or rejected (with a note).
4. **brand**: the feed picture and Reel artwork as before, then every slide
   finished with its checks (logo pixels and proportions, text contrast,
   safe margins) and one Claude vision review of all slides (relevant,
   readable, accurate to the blog). Any failure keeps the single-picture
   Reel; the reason becomes a warning. The post is never lost.
5. **validate**: rows `slide_N_logo_integrity`, `slide_N_text_contrast`,
   `slide_N_safe_margins`, `slide_review`.
6. **draft**: `prepareAutomatedReel` saves the Reel with
   `config.mode = "slides"` (and the creative direction on
   `campaign.slideDirection`, for new photos from the CRM). If that is
   refused, the single-picture Reel is saved instead.

## Reel config (`reel.config` with `mode: "slides"`)

```json
{
  "mode": "slides",
  "slides": [
    {
      "id": "s1",
      "role": "hook",
      "eyebrow": "…",
      "headline": "…",
      "answer": "…",
      "durationSec": 7,
      "motion": "zoom_in",
      "art": {
        "url": "https://res.cloudinary.com/…",
        "sha256": "…",
        "source": "photo"
      }
    },
    {
      "id": "s2",
      "role": "value",
      "eyebrow": "…",
      "headline": "…",
      "points": ["…", "…"],
      "cta": "More on aquakart.co.in",
      "durationSec": 7,
      "motion": "parallax",
      "art": { "source": "detail", "…": "…" }
    }
  ],
  "transition": { "type": "crossfade", "durationSec": 0.8 }
}
```

Limits (`SLIDE_LIMITS`): 2–3 slides; the first is the hook (answer required,
≤ 170 characters), the others value slides (2–3 points ≤ 90, CTA ≤ 48);
headline ≤ 72; 3–10 s per slide; transition 0.3–1.2 s (`crossfade`,
`fade_navy`, `slide`, `cut`). Length = sum of slides − overlaps (2 × 7 s with
0.8 s crossfade = 13.2 s). The config hash includes every slide's words, art
hash, length and motion, so any edit re-renders and drops the approval.
Single-picture hashes are unchanged.

Audio never blocks a slide Reel: no `waiting_audio`, no `AUDIO_REQUIRED` or
`SILENT_REELS_OFF`, and a track that can't be loaded renders silent. The
Instagram cover frame is set 1.5 s in (`reel.coverOffsetMs`, sent as
`thumb_offset`), after slide 1's text has appeared.

## CRM API (`/v1/crm/social-posts`, `social.manage`)

| Route                                                                                   | What                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /:id/reel` with `config.mode: "slides"`                                            | Save edited words, order, durations, motions, transition (re-renders; approval dropped)                                                                                                                                                                                       |
| `POST /:id/reel/slides/preview` `{ slides, transition }`                                | Finished slides at 540×960 as JPEG data URLs with their checks; nothing saved                                                                                                                                                                                                 |
| `POST /:id/reel/slides/:slideId/art` `{ source, scene?, requestId?, expectedRevision }` | New picture for one slide: `detail` / `reuse` (free crops of slide 1's photo; not for slide 1) or `photo` (one paid GPT Image photo, key `social:<post>:<slide>:<requestId>`, so a resend is free; checked by Claude, a rejected photo is never used: `SLIDE_PHOTO_REJECTED`) |
| `PUT /:id/reel/mode` `{ mode: "single" \| "slides" }`                                   | Switch; each mode keeps its settings (`reel.singleConfig` / `reel.slidesConfig`) for the way back                                                                                                                                                                             |

Errors: `SLIDES_NOT_SET` (409, never had slides), `SLIDE_TEXT_TOO_LONG`
(422, with the slide), `DETAIL_UNKNOWN` (409), `DIRECTION_MISSING` (409, not
made by Blog Automation), `LOGO_UNAVAILABLE` (503), image budget codes
(`DAILY_LIMIT` 429, `BUDGET_EXHAUSTED` 409, `PENDING_CONFIGURATION` 503).

The Reel view adds `mode`, `coverOffsetMs`, `slidesAvailable` and
`slidePhotos` (a new paid photo is possible).

## Settings (`social.reels.slides`)

| Key             | Default   | Meaning                                                                  |
| --------------- | --------- | ------------------------------------------------------------------------ |
| `enabled`       | true      | Automatic Reels use slides (only in Reel mode with the editorial layout) |
| `count`         | 2         | Slides per Reel (2–3)                                                    |
| `slideSec`      | null      | Seconds per slide; null: 7 for 2 slides, 5.5 for 3                       |
| `transition`    | crossfade | crossfade, fade_navy, slide, cut                                         |
| `transitionSec` | 0.8       | 0.3–1.2                                                                  |
| `extraPictures` | true      | A value slide may get its own paid photo when Claude asks for one        |

## Cost

Per automated slide Reel: the usual one paid picture and its check, plus one
Claude review of the slides; at most one more paid picture (and its check)
per value slide that asked for its own photo and only with `extraPictures`.
Close-ups and crops are free.

Tests: `test/contentSlides.test.js`, slide cases in `test/socialReels.test.js`.
