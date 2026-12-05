import { INTERNAL_LINKS, SITE_URL } from "./prompts.js";

// Deterministic SEO and safety checks for a finished blog payload. Errors
// block the draft; warnings are kept with the job for the reviewer.

const plain = (html) =>
  String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const STOP = new Set([
  "a",
  "an",
  "and",
  "for",
  "in",
  "of",
  "on",
  "the",
  "to",
  "vs",
  "with",
  "is",
  "best",
]);
const tokens = (value) =>
  String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !STOP.has(word));

// True when most of the keyword's words appear in `value` (word stems: a
// trailing "s" is ignored, so "purifiers" covers "purifier").
export const coversKeyword = (value, keyword, ratio = 0.7) => {
  const stem = (word) => word.replace(/s$/, "");
  const words = new Set(tokens(value).map(stem));
  const needed = [...new Set(tokens(keyword).map(stem))];
  if (!needed.length) return false;
  const found = needed.filter((word) => words.has(word)).length;
  return found / needed.length >= ratio;
};

export const seoChecks = (blog, primaryKeyword) => {
  const html = String(blog.description || "");
  const text = plain(html);
  const words = text.split(" ").filter(Boolean);
  const firstWords = words.slice(0, 100).join(" ");
  const h2s = [...html.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((m) =>
    plain(m[1]),
  );
  const links = [
    ...html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi),
  ].map((m) => m[1]);
  const internal = links.filter((href) => href.startsWith(SITE_URL));
  const external = links.filter((href) => !href.startsWith(SITE_URL));
  const keywordList = String(blog.keywords || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);

  const checks = [
    ["status_draft", blog.status === "draft", "Saved as a draft"],
    [
      "title_length",
      blog.title.length >= 40 && blog.title.length <= 65,
      `Title is ${blog.title.length} characters (40-65)`,
    ],
    [
      "title_keyword",
      coversKeyword(blog.title, primaryKeyword),
      "Primary keyword in the title",
    ],
    [
      "slug_format",
      /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(blog.slug || "") &&
        blog.slug.length <= 80,
      "Slug is lowercase-hyphenated",
    ],
    [
      "slug_keyword",
      coversKeyword((blog.slug || "").replace(/-/g, " "), primaryKeyword, 0.5),
      "Primary keyword in the slug",
    ],
    [
      "meta_length",
      (blog.shortDescription || "").length >= 120 &&
        blog.shortDescription.length <= 160,
      `Meta description is ${(blog.shortDescription || "").length} characters (120-160)`,
    ],
    [
      "meta_keyword",
      coversKeyword(blog.shortDescription, primaryKeyword),
      "Primary keyword in the meta description",
    ],
    [
      "word_count",
      words.length >= 1000,
      `${words.length} words (at least 1000)`,
    ],
    [
      "intro_keyword",
      coversKeyword(firstWords, primaryKeyword),
      "Primary keyword in the first 100 words",
    ],
    ["h2_count", h2s.length >= 4, `${h2s.length} <h2> sections (at least 4)`],
    [
      "h2_keyword",
      h2s.some((heading) => coversKeyword(heading, primaryKeyword, 0.5)),
      "Primary keyword in a <h2>",
    ],
    [
      "faq_section",
      h2s.some((heading) => /\bfaqs?\b|frequently asked/i.test(heading)),
      "Has an FAQs section",
    ],
    ["list", /<(ul|ol)\b/i.test(html), "Has a list"],
    ["no_h1", !/<h1\b/i.test(html), "No <h1> in the body"],
    [
      "no_media",
      !/<(img|script|style|iframe|svg|video)\b/i.test(html),
      "No images, scripts or embeds in the body",
    ],
    [
      "internal_links",
      internal.length >= 1,
      `${internal.length} internal links`,
    ],
    [
      "no_external_links",
      external.length === 0,
      external.length
        ? `External links: ${external.slice(0, 3).join(", ")}`
        : "No external links",
    ],
    [
      "keywords",
      keywordList.length >= 8 && keywordList.length <= 12,
      `${keywordList.length} keywords (8-12)`,
    ],
    ["tags", (blog.tags || []).length >= 4, `${(blog.tags || []).length} tags`],
    [
      "image_alt",
      Boolean(blog.titleImageAlt) && blog.titleImageAlt.length <= 200,
      "Banner alt text present",
    ],
    ["brand", Boolean(blog.brand), "Brand set"],
  ].map(([id, ok, detail]) => ({ id, ok: Boolean(ok), detail }));

  const warnings = [];
  if (blog.title.length < 50 || blog.title.length > 60)
    warnings.push(`Title is ${blog.title.length} characters; 50-60 is ideal`);
  if ((blog.shortDescription || "").length < 140)
    warnings.push("Meta description under 140 characters");
  if (words.length > 2000)
    warnings.push(`${words.length} words is long for one post`);
  if (
    internal.some(
      (href) =>
        !INTERNAL_LINKS.includes(href) && !INTERNAL_LINKS.includes(`${href}/`),
    )
  )
    warnings.push(
      "Has internal links to pages outside the known list; check they exist",
    );

  return { checks, warnings, wordCount: words.length };
};
