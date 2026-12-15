import { z } from "zod";

// Prompts and strict output schemas for the blog channel. Claude replies
// through structured outputs; these zod schemas are also enforced on the
// reply (lengths, counts), so an off-spec article is a retryable failure.

export const SITE_URL = "https://aquakart.co.in";
export const INTERNAL_LINKS = Object.freeze([
  `${SITE_URL}/`,
  `${SITE_URL}/products`,
]);

export const SYSTEM_PROMPT = [
  "You are the senior content writer and SEO editor for AquaKart",
  "(aquakart.co.in), an Indian store selling water purifiers (RO, UV, UF),",
  "water softeners, filters, spares and installation/maintenance services,",
  "based in Hyderabad and serving customers across India.",
  "You write original, accurate, genuinely helpful articles for Indian",
  "households and businesses, fully optimised for Google search: clear",
  "search intent, the primary keyword placed naturally, scannable structure",
  "and FAQs. Use Indian context (TDS, borewell/municipal/tanker water, hard",
  "water in Hyderabad and other cities, monsoon, BIS standards) where it",
  "helps. Never invent prices, stock, offers, statistics, certifications,",
  "testimonials, brand claims or medical claims.",
].join(" ");

const text = (min, max) => z.string().trim().min(min).max(max);

export const topicsSchema = z.object({
  topics: z
    .array(
      z.object({
        title: text(20, 90),
        primaryKeyword: text(3, 60),
        cluster: text(2, 60),
        searchIntent: z.enum(["informational", "commercial", "transactional"]),
      }),
    )
    .min(4)
    .max(12),
});

export const articleSchema = z.object({
  title: text(40, 65),
  slug: z
    .string()
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+){2,8}$/,
      "3-9 lowercase words joined by hyphens",
    )
    .max(75),
  primaryKeyword: text(3, 60),
  metaDescription: text(120, 160),
  summary: text(80, 600),
  html: text(4000, 40000),
  keywords: z.array(text(2, 60)).min(8).max(12),
  keyphrases: z.array(text(5, 100)).min(4).max(6),
  keyHighlights: z.array(text(10, 200)).min(4).max(6),
  tags: z.array(text(2, 40)).min(4).max(8),
  imageAlt: text(20, 160),
  banner: z.object({
    eyebrow: text(3, 32),
    headline: text(15, 70),
    subline: text(20, 90),
    scene: text(40, 600),
  }),
  categoryId: z.string().nullable(),
  subCategoryId: z.string().nullable(),
  productId: z.string().nullable(),
  // Extra links for staff to approve; never applied automatically.
  suggestedProductIds: z.array(z.string()).max(4).optional(),
  suggestedSubCategoryIds: z.array(z.string()).max(3).optional(),
  editorNote: text(10, 250),
});

// Banner for an existing blog: the same banner fields the article step
// writes, plus alt text.
export const bannerSchema = z.object({
  imageAlt: text(20, 160),
  banner: z.object({
    eyebrow: text(3, 32),
    headline: text(15, 70),
    subline: text(20, 90),
    scene: text(40, 600),
  }),
});

export const buildBannerPrompt = ({ title, shortDescription, excerpt }) =>
  `Write the title banner for this existing Aquakart blog post. Do not change or rewrite the article.

Title: ${title}
${
  shortDescription
    ? `Meta description: ${shortDescription}
`
    : ""
}Opening of the article:
${excerpt}

Return:
- imageAlt: describes the banner image for screen readers and names the topic naturally.
- banner.eyebrow: 1-4 words naming the topic area, e.g. "Water purifier guide".
- banner.headline: a short form of the title, at most 60 characters.
- banner.subline: one benefit-led line, at most 80 characters.
- banner.scene: a description of a simple illustration for the right side of the banner (objects, setting, mood). The illustration must contain no text, letters, numbers, logos or brand names.`;

export const svgSchema = z.object({
  svg: text(200, 150000),
});

const lines = (items, empty = "- (none)") =>
  items.length ? items.map((item) => `- ${item}`).join("\n") : empty;

export const buildTopicsPrompt = ({
  month,
  categories,
  existingTitles,
  existingTopics,
  count,
  focus = null,
}) => `Suggest ${count} new blog topics for the AquaKart blog. Today is ${month}.
${
  focus
    ? `
Every topic must be about: ${focus.label}${focus.brief ? ` (${focus.brief})` : ""}. Do not suggest topics outside this focus.
`
    : ""
}
Each topic must target one specific, realistic Google search by Indian customers (buying guides, comparisons, troubleshooting, maintenance, water quality explainers, seasonal advice, Hyderabad-specific questions). Mix intents; most should be informational or commercial.

Store categories:
${lines(categories)}

Already published or drafted (do not repeat or closely paraphrase):
${lines(existingTitles)}

Already planned topics (do not repeat):
${lines(existingTopics)}

For each topic give: a working title (not final), the primary keyword (what people type into Google), a short cluster name (e.g. "RO purifiers", "water softeners", "maintenance") and the search intent.`;

export const buildArticlePrompt = ({
  month,
  topic,
  categories,
  products,
  avoidTitles,
}) => `Write one complete blog post for the AquaKart blog. Today is ${month}.

Topic: ${topic.title}
Primary keyword: ${topic.keyword}

Do not repeat or closely paraphrase these existing titles:
${lines(avoidTitles)}

Store categories and subcategories (use ids exactly as given, or null):
${lines(categories)}

Store products (set productId only if the article is genuinely about one; else null):
${lines(products)}

Optional link suggestions for staff to review (they are not applied automatically):
- suggestedProductIds: up to 4 other products from the list above that the article genuinely helps someone choose or use. Leave empty if none fit.
- suggestedSubCategoryIds: up to 3 other subcategories from the list above that the article is genuinely about. Leave empty if none fit.
Use ids exactly as given. Never suggest a product or subcategory only because it is popular.

SEO requirements (all are checked automatically):
- title: 50-60 characters, primary keyword at or near the start, compelling, no clickbait, no brand name or suffix.
- slug: 3-7 lowercase words joined by hyphens, containing the primary keyword.
- metaDescription: 140-160 characters, includes the primary keyword and a clear reason to click.
- summary: 2-3 plain sentences.
- keywords: 8-12 search keywords, primary keyword first, Indian/Hyderabad variants where natural. keyphrases: 4-6 long-tail phrases people search. keyHighlights: 4-6 one-sentence takeaways. tags: 4-8 short Title Case tags.
- imageAlt: describes the banner image for screen readers and includes the primary keyword naturally.

Article ("html") rules:
- 1200-1600 words for Indian readers, friendly and expert, short paragraphs (at most 4 sentences), active voice, plain words.
- Allowed tags only: <p>, <h2>, <h3>, <ul>, <ol>, <li>, <strong>, <em>, <table>, <thead>, <tbody>, <tr>, <th>, <td>, <a>. No <h1>, no images, no inline styles, no markdown, no scripts.
- First paragraph answers the search intent directly and uses the primary keyword within the first 100 words.
- 5-8 descriptive <h2> sections; use the primary keyword or a close variant in at least one <h2>; <h3> for sub-points.
- At least one bulleted or numbered list; a comparison <table> when comparing options.
- A section titled "FAQs" (<h2>) with 4-5 questions as <h3>, each followed by a short <p> answer.
- End with a short conclusion that invites readers to contact AquaKart for a free water test or product advice.
- At least 2 internal links, only to these URLs: ${INTERNAL_LINKS.join(", ")}. No external links.

Banner (text drawn on the image; keep it short):
- eyebrow: 1-4 words naming the topic area, e.g. "Water purifier guide".
- headline: a short form of the title, at most 60 characters.
- subline: one benefit-led line, at most 80 characters.
- scene: a description of a simple illustration for the right side of the banner (objects, setting, mood). The illustration must contain no text, letters, numbers, logos or brand names.

editorNote: under 250 characters: what an editor should fact-check before publishing.`;

export const buildSvgPrompt = ({
  scene,
}) => `Draw a clean, modern flat-vector illustration as a single SVG.

Scene: ${scene}

Rules:
- Root element <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">.
- Only these elements: g, defs, path, rect, circle, ellipse, line, polyline, polygon, linearGradient, radialGradient, stop, clipPath.
- No text, letters, numbers, logos, brand marks, images, styles, scripts or links of any kind.
- Soft palette: aqua (#0EA5C6, #7DD3FC), navy (#0B3B5C), white, light grey; light background shape filling the canvas.
- Centered subject, generous negative space, 20-80 shapes.`;

// GPT Image artwork for blog banners: premium editorial look in the brand
// palette. Text and the real logo are added later by the brand stage.
export const buildEditorialPrompt = ({ scene }) =>
  `Premium editorial artwork for a water-care blog banner: ${scene}. Refined, realistic and calm, soft natural light, cream and deep navy palette with subtle gold accents, clean composition with generous negative space, subject centred. If a water softener, RO purifier or filter appears, show it as a plain unbranded appliance without invented labels, badges or certification marks. Absolutely no text, no letters, no numbers, no words, no logos, no watermarks, no brand marks.`;

export const buildIllustrationPrompt = ({ scene }) =>
  `Clean modern flat vector-style illustration, ${scene}. Soft aqua blue and navy palette with white, light plain background, centered subject, generous negative space, minimal and friendly. Absolutely no text, no letters, no numbers, no words, no logos, no watermarks, no brand marks.`;
