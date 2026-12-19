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

| Frame  | Size      | Generated at | Notes                                                                                        |
| ------ | --------- | ------------ | -------------------------------------------------------------------------------------------- |
| square | 1000×1000 | 1024×1024    | Non-Reel mode                                                                                |
| feed   | 1080×1350 | 1024×1536    | The post's picture in Reel mode                                                              |
| reel   | 1080×1920 | 1024×1536    | Reel and Story; text/logo clear of Instagram's overlays (top 12.5 %, bottom 20 %, sides 6 %) |

Deep navy `#04192B` background; the artwork fills the top and fades into
navy (no opaque text boxes). Content band below: eyebrow (`#7FE3F5`),
Playfair headline (white) on the left, the original logo on the right in the
same band (with its clear space), an aqua rule (`#22C3E6`) and supporting
text (`#E2EEF5`) underneath. Optional detail inset: a crop of the same
artwork (no extra paid picture), placed beside the product; left out when it
would cover the product.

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
