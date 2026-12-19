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

| Key                 | Default | Meaning                                                                                         |
| ------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `editorial`         | true    | Creative direction + editorial layout. Off: the earlier photo layout and prompts.               |
| `productReferences` | true    | Send catalogue photos as references (OpenAI edits).                                             |
| `visualCheck`       | true    | Claude checks each artwork. Off: the post carries a warning to look carefully.                  |
| `maxImageTries`     | 2       | Paid pictures per job when the check rejects one (1-3); each inside the budget and daily limit. |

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

Multi-slide educational Reels (2–3 slides, same layout and logo rules):
[SOCIAL_SLIDES.md](SOCIAL_SLIDES.md).

Tests: `test/contentCreativeV2.test.js`.
