import sharp from "sharp";
import { z } from "zod";
import { validSubject } from "./subjects.js";
import { COMPOSITIONS } from "./system.js";

// Visual quality check, run before a picture can become a post.
//
// 1. Artwork check (Claude looks at the generated picture, before any text
//    or logo is added): relevant to the topic, the right product present,
//    physically believable, prominent, people only when the direction asked
//    for them and never covering the product, no text/logos/watermarks drawn
//    by the image model, no visible defects, fits the premium navy/aqua
//    look. It also returns where the product and the detail are, which the
//    layout uses to place the inset without covering the product.
// 2. Composite checks (computed by the renderer, editorial.js): the real
//    logo is intact (pixels and proportions), text contrast, safe margins,
//    exact sizes. They are read by the validate stage.
//
// A rejected artwork is never turned into a post; the image stage may ask
// for a new picture within the configured tries, budget and daily limit.

const box = z
  .object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  })
  .nullable();

export const artworkCheckSchema = z.object({
  relevant: z.boolean(),
  productPresent: z.boolean(),
  productAccuracy: z.enum(["accurate", "doubtful", "wrong"]),
  productProminence: z.enum(["strong", "weak"]),
  peopleVisible: z.boolean(),
  peopleObscureProduct: z.boolean(),
  textOrLogoVisible: z.boolean(),
  defects: z.boolean(),
  brandFit: z.boolean(),
  score: z.number().int().min(0).max(10),
  problems: z.array(z.string().trim().max(200)).max(6),
  productBox: box,
  detailBox: box,
  // Composition v3: what the layout must keep clear of the dark fade.
  subjects: z
    .array(
      z.object({
        kind: z.enum(["face", "person", "pet", "product", "other"]),
        x: z.number(),
        y: z.number(),
        width: z.number(),
        height: z.number(),
      }),
    )
    .max(8),
  // Cinematic v3: each required subject of the topic, present or not.
  required: z
    .array(z.object({ name: z.string().trim().max(80), present: z.boolean() }))
    .max(4),
  summary: z.string().trim().min(5).max(300),
});

export const ARTWORK_CHECK_SYSTEM = [
  "You are the art director and quality checker for Aquakart, an Indian",
  "water-treatment brand (water softeners, sand and iron filters, RO",
  "purifiers, pumps). You look at one generated advertising picture before",
  "it can be used and judge it strictly against its brief. You know how real",
  "water-treatment equipment looks. You never approve a picture that does",
  "not show the right product or does not fit the topic.",
].join(" ");

export const MIN_SCORE = 6;

export const buildArtworkCheckPrompt = ({ topic, headline, direction }) => {
  const hero =
    direction.subjects.find((s) => s.role === "hero") || direction.subjects[0];
  const others = direction.subjects.filter((s) => s !== hero);
  return `Check this generated picture against its brief. It is the artwork only: the headline and the real logo are added later below it, so it must contain NO text, letters, numbers, labels, logos or watermarks itself.

Topic: ${topic}
${headline ? `Headline it will carry: ${headline}\n` : ""}Message it must make clear without words: ${direction.message}
Composition style: ${COMPOSITIONS[direction.composition]?.label || direction.composition}
Hero product: ${hero.name}. How it really looks: ${hero.look}
${others.length ? `Also expected: ${others.map((s) => `${s.name} (${s.look})`).join("; ")}\n` : ""}People: ${direction.humanPresence.needed ? `expected: ${direction.people || "a person beside the product"}` : "none expected; any person is a problem"}
${direction.detail ? `Detail for the inset: ${direction.detail.subject}\n` : ""}
Return:
- relevant: does the picture clearly communicate the topic and message?
- productPresent: is the hero product visible and identifiable as that product (not a generic tank or a different appliance)?
- productAccuracy: "accurate" when its shape, parts and proportions match the real product; "doubtful" for small oddities; "wrong" when it is the wrong kind of product or physically implausible.
- productProminence: "strong" when the hero is sharp, large enough and the clear focus; "weak" when it is small, cut off, blurred or lost.
- peopleVisible / peopleObscureProduct: whether any person (or body part) is visible, and whether they cover any part of the hero product.
- textOrLogoVisible: any readable text, letters, numbers, labels, logos or watermarks anywhere.
- defects: distorted, duplicated or melted parts, impossible plumbing, warped geometry or obvious AI artefacts.
- brandFit: premium, calm, editorial, with a dark background that can fade into deep navy; not cluttered stock lifestyle content.
- score: 0-10 overall suitability as a premium Aquakart advertisement.
- problems: short, concrete problems (empty when none).
- productBox: the hero product's bounding box as fractions of the picture (x, y, width, height between 0 and 1), or null if not visible.
- detailBox: ${direction.detail ? `a box (fractions) around "${direction.detail.subject}" for a close-up inset, roughly square and at least 0.12 wide, or null if it isn't clearly visible.` : "null."}
- subjects: boxes (fractions) of what must stay clearly visible: every face (human or animal) as "face", each whole person as "person", each pet as "pet", the hero product and its key parts as "product", any other key subject as "other". Most important first, at most 8; empty when there is nothing.
- required: ${direction.required?.length ? `for each of these, whether it is clearly visible and recognisable: ${direction.required.map((r) => `"${r.name}"`).join(", ")} (same names, same order).` : "an empty list."}
- summary: one sentence on what the picture shows.`;
};

// Pass/fail from Claude's answer and the direction.
export const judgeArtwork = (verdict, direction) => {
  const fail = [];
  const warn = [];
  if (!verdict.relevant) fail.push("does not communicate the topic");
  if (!verdict.productPresent)
    fail.push("the hero product is missing or not recognisable");
  if (verdict.productAccuracy === "wrong")
    fail.push("the product is not physically accurate");
  if (verdict.productAccuracy === "doubtful")
    warn.push("small product inaccuracies");
  if (verdict.productProminence === "weak")
    fail.push("the product is not prominent enough");
  if (verdict.peopleVisible && !direction.humanPresence?.needed)
    fail.push("a person appears although the topic doesn't need one");
  if (verdict.peopleObscureProduct) fail.push("a person covers the product");
  if (verdict.textOrLogoVisible)
    fail.push("text or a logo was drawn into the picture");
  if (verdict.defects) fail.push("visible defects or AI artefacts");
  if (!verdict.brandFit)
    warn.push("doesn't fully fit the premium Aquakart look");
  // The topic's required subjects (older verdicts have no list).
  if (Array.isArray(verdict.required))
    for (const r of direction.required || []) {
      const found = verdict.required.find(
        (v) => v.name.toLowerCase() === r.name.toLowerCase(),
      );
      if (!found?.present) fail.push(`the picture doesn't show ${r.name}`);
    }
  if (verdict.score < MIN_SCORE)
    fail.push(`overall score ${verdict.score}/10 is below ${MIN_SCORE}`);
  return {
    passed: fail.length === 0,
    failures: fail,
    warnings: warn,
    score: verdict.score,
    problems: verdict.problems || [],
    summary: verdict.summary,
    productBox: verdict.productBox || null,
    detailBox: verdict.detailBox || null,
    subjects: (verdict.subjects || []).filter(validSubject).slice(0, 8),
    required: Array.isArray(verdict.required) ? verdict.required : null,
  };
};

// The picture as Claude sees it: at most 1024 px, JPEG.
export const checkImage = async (buffer) => ({
  mimeType: "image/jpeg",
  buffer: await sharp(buffer, { limitInputPixels: 50_000_000 })
    .rotate()
    .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer(),
});

export const checkArtwork = async ({
  claudeJson,
  buffer,
  topic,
  headline,
  direction,
  signal,
}) => {
  const { data, model, usage } = await claudeJson({
    system: ARTWORK_CHECK_SYSTEM,
    prompt: buildArtworkCheckPrompt({ topic, headline, direction }),
    schema: artworkCheckSchema,
    images: [await checkImage(buffer)],
    maxTokens: 3000,
    effort: "low",
    timeoutMs: 90 * 1000,
    signal,
  });
  return { ...judgeArtwork(data, direction), model, usage, raw: data };
};

// Checks on a rendered editorial image (from renderEditorial().checks and
// its size), as validate-stage check rows.
export const compositeCheckRows = (rendered, label) => {
  const checks = rendered?.checks;
  if (!checks) return [];
  const low = (checks.contrast?.items || []).filter((c) => c.ratio < c.min);
  return [
    {
      id: `${label}_logo_integrity`,
      ok: Boolean(checks.logo?.ok),
      detail: checks.logo?.ok
        ? `${label}: original logo intact (pixel difference ${checks.logo.meanDiff}, proportions kept)`
        : `${label}: logo not intact or outside the safe area (difference ${checks.logo?.meanDiff}, proportion drift ${checks.logo?.aspectDrift})`,
    },
    {
      id: `${label}_text_contrast`,
      ok: Boolean(checks.contrast?.ok),
      detail: checks.contrast?.ok
        ? `${label}: text readable (contrast ${Math.min(...(checks.contrast.items || []).map((c) => c.ratio))}:1 or better)`
        : `${label}: low text contrast (${low.map((c) => `${c.id} ${c.ratio}:1`).join(", ")})`,
    },
    {
      id: `${label}_safe_margins`,
      ok: Boolean(checks.safeMargins?.ok),
      detail: `${label}: text and logo ${checks.safeMargins?.ok ? "inside" : "outside"} the safe margins`,
    },
  ];
};

// ---- Slide Reels ------------------------------------------------------------
//
// One look at every finished slide (picture, words and logo as the viewer
// sees them) against the blog: is each slide relevant, readable, and are
// its words supported by the blog (no invented facts)? A failing review
// never publishes anything: the post falls back to the single-picture Reel
// with the reasons shown to staff.

export const slideReviewSchema = z.object({
  slides: z
    .array(
      z.object({
        relevant: z.boolean(),
        readable: z.boolean(),
        accurate: z.boolean(),
        problems: z.array(z.string().trim().max(200)).max(4),
      }),
    )
    .min(1)
    .max(3),
  summary: z.string().trim().min(5).max(300),
});

export const SLIDE_REVIEW_SYSTEM = [
  "You review Instagram Reel slides for Aquakart, an Indian water-treatment",
  "brand, before staff see them. You check each finished slide strictly:",
  "the picture must fit what the slide says, the words must be easy to read",
  "on a phone, and every statement must be supported by the blog it comes",
  "from. You never approve invented facts, prices, offers or health claims.",
].join(" ");

export const buildSlideReviewPrompt = ({
  topic,
  slides,
  blog,
}) => `These are the ${slides.length} slides of one Reel, in order (images attached in the same order). The navy layout, the fonts and the white Aquakart logo at the right of the headline are intended.

Topic: ${topic}
${slides
  .map(
    (s, i) =>
      `Slide ${i + 1} (${s.role}): "${s.headline}"${s.answer ? ` / answer: "${s.answer}"` : ""}${s.points?.length ? ` / points: ${s.points.map((p) => `"${p}"`).join("; ")}` : ""}${s.cta ? ` / CTA: "${s.cta}"` : ""} / picture: ${s.art?.subject || "the product"}`,
  )
  .join("\n")}

Blog summary: ${blog.summary || "(none)"}
${blog.highlights?.length ? `Blog takeaways:\n${blog.highlights.map((h) => `- ${h}`).join("\n")}\n` : ""}
For every slide return:
- relevant: the picture shows something the slide is about (the right kind of product or part), not a different appliance.
- readable: all words are legible, nothing is cut off, overlapping, or hidden by the picture.
- accurate: every statement is supported by the blog summary or takeaways; false when anything is invented or contradicts them.
- problems: short, concrete problems (empty when none).
And a one-sentence summary.`;

export const reviewSlides = async ({
  claudeJson,
  composites,
  slides,
  topic,
  blog,
  signal,
}) => {
  const images = [];
  for (const buffer of composites) images.push(await checkImage(buffer));
  const { data, model, usage } = await claudeJson({
    system: SLIDE_REVIEW_SYSTEM,
    prompt: buildSlideReviewPrompt({ topic, slides, blog }),
    schema: slideReviewSchema,
    images,
    maxTokens: 3000,
    effort: "low",
    timeoutMs: 90 * 1000,
    signal,
  });
  const verdicts = slides.map((_, i) => data.slides[i] || null);
  const failures = verdicts.flatMap((v, i) =>
    !v
      ? [`slide ${i + 1} was not reviewed`]
      : [
          ...(v.relevant ? [] : [`slide ${i + 1}: picture doesn't fit`]),
          ...(v.readable ? [] : [`slide ${i + 1}: hard to read`]),
          ...(v.accurate ? [] : [`slide ${i + 1}: not supported by the blog`]),
        ],
  );
  return {
    passed: failures.length === 0,
    failures,
    slides: verdicts,
    summary: data.summary,
    model,
    usage,
  };
};
