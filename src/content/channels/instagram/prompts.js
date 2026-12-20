import { z } from "zod";
import {
  buildDirectionBlock,
  withDirection,
} from "../../creative/direction.js";

// Caption for the Instagram square banner made from a slot's blog.

const text = (min, max) => z.string().trim().min(min).max(max);

export const INSTAGRAM_SYSTEM_PROMPT = [
  "You write Instagram captions for AquaKart (@aquakart.co.in), an Indian",
  "store selling water purifiers (RO, UV, UF), water softeners, filters,",
  "spares and installation/maintenance services, based in Hyderabad.",
  "Captions are friendly, clear and useful for Indian households. Never",
  "invent prices, offers, discounts, statistics, certifications, awards,",
  "testimonials or health claims, and never promise results.",
].join(" ");

export const captionSchema = z.object({
  caption: text(80, 1800),
  altText: text(20, 300),
});

// With a Gemini photo: Claude also describes the photo to make.
export const photoCaptionSchema = captionSchema.extend({
  scene: text(40, 400),
});

const SCENE_RULES = (
  recentScenes,
) => `- scene: describe ONE photo-realistic photograph for this post in 1-3 sentences: who and what is in it, where (an Indian home, kitchen, balcony, shop or neighbourhood), the light and the mood. Show real situations (a family filling a glass from a wall-mounted RO purifier, a technician servicing a filter, limescale on a tap…). No text, signs, logos or brand names in the scene. Do not show deities or religious figures.
- The scene must be clearly different from these recent ones (different place, people, objects and angle):
${recentScenes.length ? recentScenes.map((s) => `  * ${s}`).join("\n") : "  (none yet)"}`;

export const buildCaptionPrompt = ({
  title,
  shortDescription,
  keyword,
  banner,
  photo = false,
  recentScenes = [],
  creative = false,
}) =>
  `Write the Instagram caption for a square post that shows this banner. The post promotes a helpful AquaKart blog article.

Article title: ${title}
${shortDescription ? `Article summary: ${shortDescription}\n` : ""}${keyword ? `Main keyword: ${keyword}\n` : ""}Banner text: "${banner?.headline || title}"${banner?.subline ? ` / "${banner.subline}"` : ""}

Rules:
- caption: a strong first line (it shows before "more"), then 2-4 short lines with one or two practical tips from the topic, then one call to action such as "Follow @aquakart.co.in for more water tips" or "DM us for a free water test". Plain text, a few line breaks, at most 3 emoji.
- No links or URLs (Instagram captions can't link). No prices, offers or claims you can't support.
- End with 5-10 relevant hashtags on the last line (e.g. #WaterPurifier #ROWater #Hyderabad #AquaKart), no more than 10.
- altText: describe the ${photo || creative ? "photo with its headline" : "banner image"} for screen readers in one sentence.
${photo && !creative ? SCENE_RULES(recentScenes) : ""}`;

// Festival greeting posts.
export const FESTIVAL_SYSTEM_PROMPT = [
  INSTAGRAM_SYSTEM_PROMPT,
  "For festivals you write warm, respectful greetings that suit all",
  "communities in India. You never mock or misrepresent customs, never show",
  "deities or religious figures, and never turn a greeting into a sales",
  "pitch.",
].join(" ");

export const festivalSchema = z.object({
  eyebrow: text(3, 32),
  headline: text(4, 44),
  subline: text(10, 90),
  scene: text(40, 400),
  caption: text(60, 1200),
  altText: text(20, 300),
});

export const buildFestivalPrompt = ({
  festival,
  year,
  recentScenes = [],
  pastGreetings = [],
  creative = false,
}) =>
  `Write AquaKart's Instagram greeting post for ${festival.name} (${festival.date}).
${festival.note ? `About it: ${festival.note}\n` : ""}
Return:
- eyebrow: a short line above the headline, e.g. "Festival greetings" or "AquaKart wishes you".
- headline: the greeting itself, e.g. "Happy ${festival.name}" (at most 44 characters).
- subline: one warm line, optionally with a gentle water/health touch (e.g. "Pure water, happy homes"), no offers or prices.
- caption: 2-4 short lines of greeting, at most 3 emoji, then 5-8 hashtags on the last line (#Happy${festival.name.replace(/[^A-Za-z0-9]/g, "")} #AquaKart #Hyderabad …). No links, prices, offers or claims.
- altText: one sentence describing the photo and its greeting for screen readers.
${
  creative
    ? ""
    : `- scene: ONE photo-realistic photograph that captures ${festival.name} in an Indian home or neighbourhood (typical decorations, lamps, colours, food, family moments of this festival). Where it fits naturally, a clean water element (a glass of water, a wall-mounted water purifier in the background), never forced. No text, signs, logos or brand names. No deities or religious figures.
- The scene must be clearly different from these recent ones:
${recentScenes.length ? recentScenes.map((s) => `  * ${s}`).join("\n") : "  (none yet)"}
`
}${pastGreetings.length ? `- Don't repeat these earlier greeting lines:\n${pastGreetings.map((s) => `  * ${s}`).join("\n")}\n` : ""}This post is for ${year}.`;

// Image studio (CRM "Generate"): staff give a topic or a blog; Claude
// writes the whole concept (headline, scene, caption) and GPT Image makes
// the photo from that same scene.
// Studio scenes often name several products the team asked for (e.g. a
// softener and a sand filter), so they get more room than festival scenes:
// Claude is asked for at most STUDIO_SCENE_TARGET characters and validation
// allows STUDIO_SCENE_MAX, so a slightly long answer no longer fails the
// whole step (the GPT Image prompt allows 32,000 characters).
export const STUDIO_SCENE_TARGET = 700;
export const STUDIO_SCENE_MAX = 1200;
// subjects: the products/objects the picture is about, each with how it
// really looks (GPT Image draws generic tanks otherwise); people: who is in
// it and what they do. The scene says where and what happens and names the
// products only, so two posts about the same products don't read as the
// same scene.
const studioSubjectSchema = z.object({
  name: text(2, 60),
  look: text(20, 400),
});
export const studioSchema = festivalSchema.extend({
  scene: text(40, STUDIO_SCENE_MAX),
  subjects: z.array(studioSubjectSchema).min(1).max(4),
  people: text(10, 300),
});

// How AquaKart's products look, for Claude to describe them to GPT Image.
export const PRODUCT_LOOKS = [
  "water softener: a tall (about 1-1.5 m) cylindrical FRP resin vessel in blue, grey or black with a round control valve head on top, plumbed in, standing next to its separate brine (salt) tank, a white or blue plastic tank with a lid",
  "sand filter (multigrade / pressure sand filter): a tall cylindrical FRP pressure vessel in blue, grey or black with a multiport valve and a round pressure gauge on top, plumbed in",
  "iron removal filter: looks like a sand filter (tall FRP vessel with a valve head on top), often installed beside the softener",
  "whole-house installation: the filters stand side by side on the floor of a utility area, terrace or near the sump, joined by neat white PVC/CPVC pipes and valves to the home's water storage tank (a black or white plastic overhead or sump tank)",
  "RO water purifier: a wall-mounted domestic purifier (white or black cabinet) with a small dispensing tap, in a kitchen",
];

export const buildStudioPrompt = ({
  topic,
  blog = null,
  note = null,
  recentScenes = [],
  avoid = null,
}) =>
  `Create the concept for one AquaKart Instagram post (a square photo with a short headline and the AquaKart logo on top).

Topic: ${topic}
${blog?.title && blog.title !== topic ? `Based on the blog article: ${blog.title}\n` : ""}${blog?.shortDescription ? `Article summary: ${blog.shortDescription}\n` : ""}${note ? `What the team wants: ${note}\n` : ""}
Return:
- eyebrow: a short line above the headline (at most 32 characters), e.g. "Water tip" or "Did you know?".
- headline: the main message (at most 44 characters), clear at a glance.
- subline: one supporting line (at most 90 characters). No prices, offers or claims you can't support.
- subjects: the products or objects this photo is about (1-4), the main subject of the picture. Include the product the title is about${note ? " and every product or object the team names above" : ""}. For each give name and look: what the real thing looks like and where it stands, so a photographer could place it (use the product looks below). Generic tanks or unrelated appliances are wrong.
- people: at least one person in the photo and what they do with or beside the subjects (e.g. a homeowner checking the softener's valve head, a technician connecting the sand filter's pipes), Indian, natural, not posing at the camera. They must not hide the subjects.
- scene: ONE photo-realistic photograph in 2-4 sentences and at most ${STUDIO_SCENE_TARGET} characters: where it is (an Indian home, utility area, terrace, kitchen, shop or neighbourhood), what the people are doing, the camera angle, the light and the mood. Refer to the subjects by name only (their looks are in subjects). Show a real situation that fits the headline. No text, signs, logos or brand names. Do not show deities or religious figures. Keep the top-left corner and the bottom third calm (the logo and headline go there).
- caption: a strong first line, then 2-4 short lines with one or two practical points from the topic, then one call to action such as "Follow @aquakart.co.in for more water tips" or "DM us for a free water test". At most 3 emoji. No links. End with 5-10 relevant hashtags on the last line.
- altText: one sentence describing the photo and its headline for screen readers.
- The scene (place, people, action, angle) must be clearly different from these recent ones; the same products may appear again:
${recentScenes.length ? recentScenes.map((s) => `  * ${s}`).join("\n") : "  (none yet)"}
${avoid ? `- Your last scene was too close to this recent one; change the place, the people, what they do and the camera angle:\n  * ${avoid}\n` : ""}
Product looks:
${PRODUCT_LOOKS.map((s) => `  * ${s}`).join("\n")}`;

// --- Creative system v2 ------------------------------------------------------
// The same posts with Claude's creative direction (src/content/creative):
// instead of a free "scene", Claude picks the composition style, the
// products (with catalogue ids), whether a person is needed, the scene,
// light, background, an inset detail and the Reel motion.

export const squareCreativeSchema = withDirection(captionSchema);

export const buildSquareCreativePrompt = (plan) =>
  `${buildCaptionPrompt({ ...plan, photo: false, creative: true })}${buildDirectionBlock(
    {
      title: plan.title,
      summary: plan.shortDescription || plan.summary || null,
      keyword: plan.keyword,
      category: plan.category,
      excerpt: plan.excerpt || null,
      products: plan.products || [],
      recentScenes: plan.recentScenes || [],
      avoid: plan.avoid || null,
    },
  )}`;

// Multi-slide educational Reels (creative/slides.js): the caption, the
// creative direction for slide 1's photo, and the words of every slide.
// Limits match normalizeSlides so the CRM can edit them the same way.
const slideVisual = z.object({
  source: z
    .enum(["detail", "photo"])
    .describe(
      "detail: a close-up cut from slide 1's photo (no extra cost; only when the direction has a detail close-up that shows this slide's point). photo: a new photograph for this slide.",
    ),
  subject: text(3, 120).describe("What the picture must show"),
  scene: text(40, 700)
    .nullable()
    .describe(
      "For source photo: the photograph to make, same rules as the direction's scene (real product, no text or logos). null for detail.",
    ),
  why: text(5, 160),
});

export const slideTextSchema = z.object({
  hook: z.object({
    eyebrow: text(3, 32),
    headline: text(15, 72),
    answer: text(40, 170).describe(
      "The concise, useful answer to the headline, in one or two sentences. Never a teaser.",
    ),
  }),
  value: z
    .array(
      z.object({
        eyebrow: text(3, 32),
        headline: text(10, 72),
        points: z.array(text(15, 90)).min(2).max(3),
        cta: text(5, 48).nullable(),
        visual: slideVisual,
      }),
    )
    .min(1)
    .max(2),
});

export const squareSlidesSchema = withDirection(captionSchema).extend({
  slides: slideTextSchema,
});

export const buildSlidesBlock = ({
  count = 2,
  summary = null,
  highlights = [],
  excerpt = null,
  hasDetail = true,
}) => `

The post is also a ${count}-slide educational Instagram Reel. Write the words of each slide (the app draws them in the brand fonts; never put text in a picture):
- slides.hook (slide 1): a topic-specific headline (not clickbait) and right under it the concise, useful ANSWER (1-2 sentences, at most 170 characters). The viewer must learn the answer from slide 1 alone; never end on an open question.
- slides.value (${count - 1} slide${count > 2 ? "s" : ""}): a short headline and 2-3 practical points (each at most 90 characters): takeaways, benefits, maintenance tips, comparisons or explanations taken from the blog below. Only facts the blog states; no prices, offers, statistics, guarantees or health claims. cta: a quiet line such as "More on aquakart.co.in" on the last slide, or null; never an offer or a price.
- Each value slide's visual: "detail" reuses a close-up of slide 1's photo (free) when the direction's detail shows what the slide talks about${hasDetail ? "" : " (this direction has no detail: use photo)"}; otherwise "photo" with a scene for a visually different photograph (a component close-up, the product in use, or an illustrative scene) of the same real products.
- Keep every slide's words consistent with the caption and with each other.
${
  summary
    ? `
Blog summary: ${summary}`
    : ""
}${
  highlights.length
    ? `
Blog takeaways:
${highlights.map((h) => `- ${h}`).join("\n")}`
    : ""
}${
  excerpt
    ? `
Blog text (start):
${excerpt}`
    : ""
}`;

export const buildSquareSlidesPrompt = (plan) =>
  `${buildSquareCreativePrompt(plan)}${buildSlidesBlock({
    count: plan.slides?.count || 2,
    summary: plan.summary || plan.shortDescription,
    highlights: plan.highlights || [],
    excerpt: plan.excerpt || null,
  })}`;

const greetingFields = festivalSchema.omit({ scene: true });
export const festivalCreativeSchema = withDirection(greetingFields);

export const buildFestivalCreativePrompt = ({
  festival,
  year,
  recentScenes = [],
  pastGreetings = [],
}) =>
  `${buildFestivalPrompt({ festival, year, recentScenes, pastGreetings, creative: true })}${buildDirectionBlock(
    {
      title: `${festival.name} greeting`,
      summary: festival.note || null,
      occasion: `${festival.name} (${festival.date}); use the seasonal_festival composition unless another style clearly suits the greeting better. No deities or religious figures.`,
      recentScenes,
    },
  )}`;

export const studioCreativeSchema = withDirection(greetingFields);

export const buildStudioCreativePrompt = ({
  topic,
  blog = null,
  note = null,
  products = [],
  category = null,
  recentScenes = [],
  avoid = null,
}) =>
  `Create the concept for one AquaKart Instagram post: a premium editorial advertising picture with a short headline, supporting text and the real AquaKart logo.

Topic: ${topic}
${blog?.title && blog.title !== topic ? `Based on the blog article: ${blog.title}\n` : ""}${blog?.shortDescription ? `Article summary: ${blog.shortDescription}\n` : ""}${note ? `What the team wants: ${note}\n` : ""}
Return:
- eyebrow: a short line above the headline (at most 32 characters), e.g. "Water tip" or "Did you know?".
- headline: the main message (at most 44 characters), clear at a glance.
- subline: one supporting line (at most 90 characters). No prices, offers or claims you can't support.
- caption: a strong first line, then 2-4 short lines with one or two practical points from the topic, then one call to action such as "Follow @aquakart.co.in for more water tips" or "DM us for a free water test". At most 3 emoji. No links. End with 5-10 relevant hashtags on the last line.
- altText: one sentence describing the photo and its headline for screen readers.
${note ? "- Every product or object the team names above must be among the subjects.\n" : ""}${buildDirectionBlock(
    {
      title: topic,
      summary: blog?.shortDescription || null,
      note,
      category,
      products,
      recentScenes,
      avoid,
    },
  )}`;
