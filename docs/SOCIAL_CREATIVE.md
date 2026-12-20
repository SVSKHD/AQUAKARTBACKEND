# Social creative system v2 (editorial layout, creative direction, visual check)

Every automated social picture (blog posts, festival greetings, Image studio)
goes through one versioned design system in `src/content/creative/`.
Version: `CREATIVE_VERSION = 2` (`system.js`). Blog articles and blog banners
are not changed.

## Pipeline (same channels and stages as before)

| Stage    | What happens in v2                                                                                                                                                                                                                                                                                                                                  |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plan     | Blog posts: the blog's catalogue products (`productId`, `suggestedProductIds`) are loaded with title, category and first photo (`repo.loadProductRefs`). Image studio: the picked blog's `product` / `relatedProducts`. `plan.creative` is true when `social.creative.editorial` is on (and the post uses a photo).                                 |
| write    | Claude returns the caption (and the headline texts for festivals / studio) plus a **creative direction** (`direction.js`): message, composition style, reason, products (with `catalogueId`, hero/secondary), whether a person is genuinely needed, scene, light, background, an optional inset detail and the Reel motion.                         |
| image    | GPT Image makes logo-free, text-free artwork from `buildArtPrompt` (aspect-aware: where the products must sit for the frame). With catalogue photos the request is an **edit with references** (at most 2). Claude then **checks the artwork** (`visualCheck.js`); a rejected picture is made again with the problems named, up to `maxImageTries`. |
| brand    | `renderEditorial` (`editorial.js`) renders the same artwork into the post's frames (4:5 feed + 9:16 Reel in Reel mode, else the 1:1 square) with the real WHITE logo file. No extra paid picture.                                                                                                                                                   |
| validate | Sizes and caption as before, plus the composite checks measured by the renderer (logo integrity, text contrast, safe margins) and the visual check result. Anything failing stops the post.                                                                                                                                                         |
| draft    | Unpublished draft as before. In Reel mode the campaign records the composition, the motion and the picture area a zoom may move.                                                                                                                                                                                                                    |

## Composition styles (`COMPOSITIONS`)

`product_showcase`, `technical_spotlight`, `problem_solution`,
`product_comparison`, `installation_showcase`, `human_interaction`,
`maintenance_education`, `seasonal_festival`. People appear only when the
direction says `humanPresence.needed` (otherwise the art prompt says "No
people" and a person in the picture fails the check); a person never covers
the product.

Product looks (`PRODUCT_LIBRARY`): automatic/manual softeners and the 8/25/40/100 L
sizes, sand and iron filters, wall-mounted and under-counter RO, pressure
booster and submersible pumps, brine tanks, control valves, cartridges,
whole-house systems, hard-water stains. No model numbers, specifications or
brand names are ever drawn.

## Layout (`EDITORIAL_FRAMES`)

| Frame  | Size      | Generated at | Notes                                               |
| ------ | --------- | ------------ | --------------------------------------------------- |
| square | 1000×1000 | 1024×1024    | Non-Reel mode                                       |
| feed   | 1080×1350 | 1024×1536    | The post's picture in Reel mode                     |
| reel   | 1080×1920 | 1024×1536    | Reel and Story (one picture serves both, see below) |

### Composition v3 (`layout.composition = 3`)

Deep navy `#04192B` background with the photograph on top; no opaque text
boxes. The content block (eyebrow `#7FE3F5`, Playfair headline in white, an
aqua rule `#22C3E6`, supporting text `#E2EEF5`) sits at the bottom of the
frame, ending at the bottom margin (44 px square, 48 px feed). The original
logo stays on the headline's row, at its right.

- **Photo area.** Everything above the words shows the photograph: about
  73 % of the height on feed, 67 % on square, 58 % on the 9:16 frame
  (`layout.metrics.photoArea`); the photo is fully clear down to 59 % /
  53 % / 46 % (`photoClear`). Composition v2 left 46 % / 42 % / 36 % fully
  clear.
- **Fade.** Starts low and is short: it reaches 86 % navy (`textOpacity`)
  just above the eyebrow, over 13 % of the height on feed/square and 11 % on
  9:16, with a smootherstep curve (no visible edge), then turns solid behind
  the headline. Frame settings: `fade` in `src/content/creative/system.js`.
- **Subjects.** The picture check now returns `subjects`: boxes of faces
  (people and animals), people, pets, the hero product and other key things.
  `placeArtwork` (`src/content/creative/subjects.js`) scales, zooms (up to
  1.2×) and shifts the artwork so the weighted subjects stay out of the dark
  part of the fade and inside the canvas; faces weigh most, then products and
  pets. It may also pick a shorter ramp (down to 7 % / 6 %) when that keeps a
  subject clear. Older verdicts (only `productBox`) and pictures without a
  check use a local estimate of the busiest area (`estimateSubjects`).
  `layout.metrics.subjects` reports, per subject, how much the fade covers
  and how much the edges crop; `checks.subjects` names a face, product or pet
  left under the dark part. It is information only and never blocks a draft
  (a ball at the very bottom of a wide photo, say).
- **Inset.** The optional close-up sits just above the words and is left out
  when it would touch a face, cover more than 12 % of a product or pet, or be
  more than a third product.
- **Contrast.** Every text box is still measured against the composited
  background (`checks.contrast`, 4.5:1 minimum); the words sit on at least
  86 % navy.

### Cinematic layout v4 (`social.creative.layout = "cinematic"`, default)

`cinematic.js` (`CINEMATIC_VERSION = 4`) replaces the navy band with a
magazine-style picture. Every layer is composited with sharp; GPT Image only
makes the logo-free, text-free photo.

- **Back**: a blurred, darkened copy of the same photo (no extra picture), so
  the frame is never flat navy.
- **Card**: the photo in a rounded card (margin 30/32/36 px, radius 30/32/36
  for square/feed/Reel) with a soft shadow. The cover crop is subject-aware
  and may zoom up to 1.35× to lift low subjects above the text.
- **Scrim**: a short local navy shade behind the text only (no full-height
  gradient).
- **Bottom row** (bottom of the safe area): eyebrow + headline LEFT,
  `aquakart.co.in` CENTRED between the headline column and the logo, the
  real white logo RIGHT at 100 % opacity. Body text (the answer, 2–3 points
  with aqua dashes) sits above the row.
- **Watermark**: the same logo file's alpha × 0.10, centred at 46 % of the
  height, behind the text. Never redrawn or recoloured; the source file is
  not changed.
- **Palette**: navy #04192B, aqua #22C3E6, light cyan #7FE3F5, white,
  #E2EEF5.
- **85:15**: text boxes (eyebrow, headline, body) may cover at most 15 % of
  the canvas; picture area (canvas minus text) and the sharp card must be
  at least 85 % (the required logo + domain row is reported as `brandShare`, not charged to text). Text that doesn't fit at a readable size throws
  `TEXT_OVERFLOW` (slides: `SLIDE_TEXT_TOO_LONG`): split it across slides,
  never shrink it.

Extra composite checks (validate rows, also per slide as `slide_N_…`):
`*_text_share`, `*_visual_share`, `*_watermark` (opacity within 0.005 of
0.10), `*_domain` (present, inside the safe area), `*_corners` (corner pixel
shows the back layer, so the card is really rounded), alongside the existing
logo integrity (region difference ≤ 6, aspect drift ≤ 2 %), contrast ≥ 4.5
against the composited plate plus watermark, and safe margins.

`layout: "editorial"` keeps composition v3 below unchanged.

### Topic subjects (`topics.js`)

`requiredSubjects({title, keyword, summary, category, excerpt, occasion})`
reads the topic and returns up to 4 subjects the picture must show, for
example: cats → softener + domestic cat + pet bowl; resin → softener + resin
beads; overhead tank scaling → overhead tank + scale deposits; electricity →
softener + electronic controller; sand filter → filter + media/parts; RO
maintenance → RO + membrane/cartridges. Animals appear only when the title or
keyword names them. The list is added to Claude's direction prompt, kept on
`direction.required`, written into the art prompt ("MUST CLEARLY SHOW…", and
"No animals or pets." when none are required) and checked by the visual check
(`required[]`; a missing subject fails the picture and the next try names
it). Verdicts from before this change have no `required` and are not judged on
it.

### Reels and Stories

The 9:16 picture is the Reel's artwork and, for picture posts, the Story
(a Reel's Story is the Reel video itself), so its safe area is the union of
both: top 14 % (Story header), bottom 20 % (Reel caption and Story reply
bar), left 6 %, right 12 % (the Reel's like/comment/share column). The words
end above the bottom 20 %, so the 9:16 frame keeps that area plain navy;
feed and square use only their small margins.

Logo: never generated. The configured white logo file is resized with its
proportions and composited last; the renderer verifies its pixels and
proportions in the final JPEG (`checks.logo`).

## Reel motion

`direction.motion` (`slow_zoom_in` / `slow_zoom_out` / `still`) sets the
automated Reel's effect when the 9:16 artwork is editorial. The post keeps
`campaign.motionArea` ({ mediaId, top, height }); the renderer then zooms only
that area (`motionRegion` in `src/social/reels/ffmpeg.js`) so the headline and
logo stay still. Staff choosing a zoom in the Reel editor get the same
behaviour for that artwork; other artwork zooms whole, as before.

## Settings (`social.creative`, Blog Automation settings)

| Key                 | Default   | Meaning                                                                                                  |
| ------------------- | --------- | -------------------------------------------------------------------------------------------------------- |
| `editorial`         | true      | Creative direction + editorial layout. Off: the earlier photo layout and prompts.                        |
| `productReferences` | true      | Send catalogue photos as references (OpenAI edits).                                                      |
| `visualCheck`       | true      | Claude checks each artwork. Off: the post carries a warning to look carefully.                           |
| `maxImageTries`     | 2         | Paid pictures per job when the check rejects one (1-3); each inside the budget and daily limit.          |
| `layout`            | cinematic | `cinematic` (v4: photo card, text ≤ 15 %, centred domain, 10 % watermark) or `editorial` (v3 navy band). |

## Failures

- A rejected picture never becomes a post. Blog posts fall back on their last
  attempt to the blog's own illustration (older square layout, with a
  warning); festival and Image studio jobs fail with `VISUAL_CHECK_FAILED`
  listing the problems.
- `VISUAL_CHECK_UNAVAILABLE` (Claude couldn't look): retried; the next
  attempt reuses the stored picture (no new payment).
- Ledger idempotency is unchanged: keys `<job>:image:v<n>`, one per try.

## Backward compatibility

Jobs and Image studio concepts stored before v2 keep their layout (the brand
stage uses the editorial layout only when the write output has
`creative.version >= 2` and a direction). A "same concept" requeue of an older
concept with subjects gets a direction built from them
(`directionFromLegacyConcept`); without subjects it keeps the older layout.
Posts already published are not touched.

## Offline preview

`npm run creative:samples -- --out /tmp/creative [--logo logo-white.png]`
renders eight sample topics in all three frames with placeholder artwork,
the art prompts and the composite checks (`report.json`, `sheet-feed.jpg`).
No paid call, nothing stored or published.

`npm run creative:cinematic -- --out /tmp/cinematic [--logo logo-white.png]
[--art-dir photos/] [--video]` renders the six V3 test topics (cats, resin
lifespan, overhead tank scaling, softener maintenance, RO maintenance,
festival) in the cinematic layout: feed, square, Reel, both slides,
`contact-slides.jpg`, `report.json` (required subjects, text shares, checks)
and, with `--video`, the real FFmpeg slide Reel (`<topic>-reel.mp4`, silent AAC track).
Without `--art-dir` it uses illustrated stand-in scenes labelled "STAND-IN
ART"; `--art-dir` takes real photos named `<topic>-1.jpg` / `<topic>-2.jpg`.
No paid call, nothing stored or published.

Multi-slide educational Reels (2–3 slides, same layout and logo rules):
[SOCIAL_SLIDES.md](SOCIAL_SLIDES.md).

Tests: `test/contentCreativeV2.test.js`.
