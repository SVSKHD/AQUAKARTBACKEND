import { z } from "zod";
import Seo from "../models/seo.js";
import { createClaudeJson } from "../content/providers/claude.js";
import { getSecret } from "../content/settings.js";
import { buildCatalog, canonicalFor, stripHtml } from "./seoReadiness.js";

// "Fill with Claude" in the CRM's SEO & Indexing Control Center. Claude writes
// only the copy (titles, descriptions, keywords); the canonical URL, robots,
// share image and JSON-LD come from the page's own catalog data, so nothing
// like a price or picture is invented. Nothing is saved here: the CRM loads
// the suggestion into the editor and staff approve it as usual.

export const MAX_FILL_PAGES = 10;
export const FILL_MODES = Object.freeze(["missing", "all"]);
const CONTENT_CHARS = 700;
const NOTE_CHARS = 300;

export const SEO_FILL_SYSTEM = [
  "You are the SEO specialist for AquaKart (aquakart.co.in), a Hyderabad-based",
  "Indian store whose core business is water softeners (automatic and manual,",
  "for homes, apartments and businesses), alongside water purifiers (RO, UV,",
  "UF), filters, spares and installation/service. Write search and social",
  "metadata for Indian buyers that is accurate to each page. Lean towards",
  "water softener and hard-water search intent only where the page is",
  "genuinely about it. Never invent prices, discounts, offers, stock,",
  "ratings, awards, certifications or health claims.",
].join(" ");

const text = (min, max) => z.string().trim().min(min).max(max);

export const seoFillSchema = z.object({
  pages: z
    .array(
      z.object({
        pageKey: z.string().trim().min(1).max(100),
        title: text(20, 70),
        description: text(80, 170),
        keywords: z.array(text(2, 60)).min(4).max(12),
        ogTitle: text(15, 90),
        ogDescription: text(50, 200),
      }),
    )
    .min(1)
    .max(MAX_FILL_PAGES),
});

const clip = (value, max) => {
  const textValue = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (textValue.length <= max) return textValue;
  const cut = textValue.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trim();
};

const isHttpUrl = (value) => /^https?:\/\/\S+$/i.test(String(value || ""));

const firstPhoto = (photos) => {
  if (!Array.isArray(photos)) return "";
  for (const photo of photos) {
    const url =
      typeof photo === "string" ? photo : photo?.secure_url || photo?.url;
    if (isHttpUrl(url)) return String(url).trim();
  }
  return "";
};

// The page's own picture (product photo, blog title image), or "".
export const pageImage = (entity) => {
  const source = entity?.source || {};
  return firstPhoto(source.photos) || firstPhoto(source.titleImages);
};

const pageContent = (source = {}) =>
  stripHtml(
    source.shortDescription ||
      source.summary ||
      source.description ||
      source.content ||
      "",
  );

const describePage = ({ entity, seo, categoryTitle }) => {
  const source = entity.source || {};
  const lines = [
    `pageKey: ${entity.pageKey}`,
    `type: ${entity.entityType}`,
    `url: ${canonicalFor(entity.route)}`,
    `name: ${clip(entity.title, 120)}`,
  ];
  if (source.brand) lines.push(`brand: ${clip(source.brand, 60)}`);
  if (categoryTitle) lines.push(`category: ${clip(categoryTitle, 80)}`);
  const content = pageContent(source);
  if (content) lines.push(`content: ${clip(content, CONTENT_CHARS)}`);
  if (seo?.title) lines.push(`currentTitle: ${clip(seo.title, 120)}`);
  if (seo?.description)
    lines.push(`currentDescription: ${clip(seo.description, 300)}`);
  if (seo?.keywords?.length)
    lines.push(`currentKeywords: ${seo.keywords.slice(0, 15).join(", ")}`);
  return lines.join("\n");
};

export const buildFillPrompt = (pages, note = "") => {
  const extra = clip(note, NOTE_CHARS);
  return `Write SEO metadata for these ${pages.length} AquaKart pages.${extra ? `\nNote from the AquaKart team: ${extra}` : ""}

${pages.map((page, index) => `### Page ${index + 1}\n${describePage(page)}`).join("\n\n")}

Return one entry per page in "pages", with the exact pageKey from above.

Rules:
- title: 45-60 characters, primary keyword first, specific to the page; may end with "| AquaKart" if it fits.
- description: 140-160 characters, primary keyword plus a clear benefit or call to action that is true for AquaKart (for example free water test or installation in Hyderabad) only where it fits the page.
- keywords: 6-10 terms people in India actually search, most important first, long-tail and Hyderabad/India variants where natural, no duplicates.
- ogTitle / ogDescription: the same message written for people sharing the page on WhatsApp, Facebook or X; friendlier, not a copy of the title.
- Keep what already works in the current values; do not keyword-stuff.`;
};

// JSON-LD from catalog data only (no prices, ratings or stock invented).
export const buildSchemaJson = (entity, { description, image }) => {
  const source = entity.source || {};
  const url = canonicalFor(entity.route);
  const base = { "@context": "https://schema.org" };
  const withImage = image ? { image: [image] } : {};

  if (entity.entityType === "product") {
    const price = Number(source.price);
    return {
      ...base,
      "@type": "Product",
      name: entity.title,
      description,
      url,
      ...withImage,
      ...(source.brand && {
        brand: { "@type": "Brand", name: String(source.brand) },
      }),
      ...(source.sku && { sku: String(source.sku) }),
      ...(source.gtin && { gtin: String(source.gtin) }),
      ...(source.mpn && { mpn: String(source.mpn) }),
      ...(Number.isFinite(price) &&
        price > 0 && {
          offers: {
            "@type": "Offer",
            priceCurrency: "INR",
            price: String(price),
            url,
          },
        }),
    };
  }

  if (entity.entityType === "blog") {
    const organization = {
      "@type": "Organization",
      name: "AquaKart",
      url: "https://aquakart.co.in",
    };
    const date = (value) =>
      value && !Number.isNaN(new Date(value).getTime())
        ? new Date(value).toISOString()
        : undefined;
    return {
      ...base,
      "@type": "BlogPosting",
      headline: clip(entity.title, 110),
      description,
      url,
      mainEntityOfPage: url,
      ...withImage,
      ...(date(source.createdAt) && { datePublished: date(source.createdAt) }),
      ...(date(source.updatedAt) && { dateModified: date(source.updatedAt) }),
      author: organization,
      publisher: organization,
    };
  }

  return {
    ...base,
    "@type":
      entity.entityType === "category" || entity.entityType === "subcategory"
        ? "CollectionPage"
        : "WebPage",
    name: entity.title,
    description,
    url,
    ...withImage,
  };
};

const isEmpty = (value) =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && !value.trim()) ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0);

// Claude's copy; "all" replaces these even when they are already filled.
const COPY_FIELDS = Object.freeze([
  "title",
  "description",
  "keywords",
  "ogTitle",
  "ogDescription",
  "twitterTitle",
  "twitterDescription",
]);
// Built from page data; only ever filled when empty (a hand-set canonical,
// noindex or image is never overwritten).
const PAGE_FIELDS = Object.freeze([
  "canonicalUrl",
  "robots",
  "ogImage",
  "twitterImage",
  "schemaJson",
]);

const uniqueKeywords = (keywords) => {
  const seen = new Set();
  return keywords
    .map((keyword) => clip(keyword, 60))
    .filter((keyword) => {
      const key = keyword.toLowerCase();
      if (!keyword || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 12);
};

// Combines the current record (or none) with Claude's copy. Returns the full
// record to load into the editor and the list of fields that changed.
// Claude's target lengths; reviewed copy saved from the product form uses the
// SEO model's limits instead (REVIEWED_LIMITS) so staff edits aren't cut.
const CLAUDE_LIMITS = Object.freeze({
  title: 70,
  description: 170,
  og: 90,
  ogDescription: 200,
});
const REVIEWED_LIMITS = Object.freeze({
  title: 120,
  description: 500,
  og: 120,
  ogDescription: 500,
});

export const mergeSuggestion = ({
  entity,
  seo,
  generated,
  mode = "missing",
  limits = CLAUDE_LIMITS,
}) => {
  const image = pageImage(entity);
  const description = clip(generated.description, limits.description);
  const suggestion = {
    title: clip(generated.title, limits.title),
    description,
    keywords: uniqueKeywords(generated.keywords),
    ogTitle: clip(generated.ogTitle, limits.og),
    ogDescription: clip(generated.ogDescription, limits.ogDescription),
    twitterTitle: clip(generated.ogTitle, limits.og),
    twitterDescription: clip(generated.ogDescription, limits.ogDescription),
    canonicalUrl: canonicalFor(entity.route),
    robots: "index,follow",
    ogImage: image,
    twitterImage: image,
    schemaJson: buildSchemaJson(entity, { description, image }),
  };

  const current = seo || {};
  const record = {
    pageKey: entity.pageKey,
    route: entity.route,
    active: seo ? seo.active !== false : true,
  };
  const filled = [];
  for (const field of [...COPY_FIELDS, ...PAGE_FIELDS]) {
    const replace =
      isEmpty(current[field]) ||
      (mode === "all" && COPY_FIELDS.includes(field));
    if (replace && !isEmpty(suggestion[field])) {
      record[field] = suggestion[field];
      filled.push(field);
    } else {
      record[field] = current[field] ?? (field === "schemaJson" ? null : "");
    }
  }
  if (!Array.isArray(record.keywords)) record.keywords = [];
  return { seo: record, filled };
};

const categoryTitlesFrom = (catalog) =>
  new Map(
    catalog
      .filter((entity) => entity.entityType === "category")
      .map((entity) => [String(entity.entityId), entity.title]),
  );

export const normalizePageKeys = (value) => [
  ...new Set(
    (Array.isArray(value) ? value : [])
      .map((key) =>
        String(key || "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  ),
];

export const fillError = (message, { status = 400, code } = {}) => {
  const error = new Error(message);
  error.statusCode = status;
  if (code) error.code = code;
  return error;
};

const defaultDeps = () => ({
  claudeJson: createClaudeJson({ getSecret }),
  loadCatalog: buildCatalog,
  loadSeo: (pageKeys) => Seo.find({ pageKey: { $in: pageKeys } }).lean(),
});

export const runSeoClaudeFill = async (
  { pageKeys: rawKeys, mode = "missing", note = "" } = {},
  deps = defaultDeps(),
) => {
  const pageKeys = normalizePageKeys(rawKeys);
  if (!pageKeys.length)
    throw fillError("Choose at least one page", { code: "NO_PAGES" });
  if (pageKeys.length > MAX_FILL_PAGES)
    throw fillError(`Claude can fill up to ${MAX_FILL_PAGES} pages at a time`, {
      code: "TOO_MANY_PAGES",
    });
  if (!FILL_MODES.includes(mode))
    throw fillError('mode must be "missing" or "all"', { code: "BAD_MODE" });

  const [catalog, records] = await Promise.all([
    deps.loadCatalog(),
    deps.loadSeo(pageKeys),
  ]);
  const categoryTitles = categoryTitlesFrom(catalog);
  const entityByKey = new Map(
    catalog.map((entity) => [entity.pageKey, entity]),
  );
  const seoByKey = new Map(records.map((record) => [record.pageKey, record]));

  const failed = [];
  const pages = [];
  for (const pageKey of pageKeys) {
    const entity = entityByKey.get(pageKey);
    if (!entity) {
      failed.push({ pageKey, error: "This page is not in the catalog" });
      continue;
    }
    pages.push({
      entity,
      seo: seoByKey.get(pageKey) || null,
      categoryTitle: categoryTitles.get(String(entity.source?.category)),
    });
  }
  if (!pages.length)
    throw fillError("None of these pages are in the catalog", {
      code: "UNKNOWN_PAGES",
    });

  const result = await deps.claudeJson({
    system: SEO_FILL_SYSTEM,
    prompt: buildFillPrompt(pages, note),
    schema: seoFillSchema,
    maxTokens: Math.min(16000, 1500 + pages.length * 600),
    effort: "medium",
  });

  const generatedByKey = new Map(
    result.data.pages.map((entry) => [entry.pageKey.toLowerCase(), entry]),
  );
  const items = [];
  for (const page of pages) {
    const generated = generatedByKey.get(page.entity.pageKey);
    if (!generated) {
      failed.push({
        pageKey: page.entity.pageKey,
        error: "Claude returned nothing for this page; try it again",
      });
      continue;
    }
    const { seo, filled } = mergeSuggestion({
      entity: page.entity,
      seo: page.seo,
      generated,
      mode,
    });
    items.push({
      pageKey: page.entity.pageKey,
      label: page.entity.title,
      entityType: page.entity.entityType,
      exists: Boolean(page.seo),
      seo,
      filled,
      missingImage: !seo.ogImage,
    });
  }

  return {
    mode,
    items,
    failed,
    model: result.model,
    repaired: result.repaired || [],
    usage: result.usage,
  };
};

// Claude's copy for one page that staff already reviewed elsewhere (the
// product form). Builds the full record the same way as a fill (canonical,
// image and schema from the page data; a set canonical/robots/image kept)
// and returns what to save. The caller validates and saves it.
// Staff may edit the copy before saving, so only the SEO model's own limits
// apply here (not Claude's target lengths).
export const seoCopySchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  keywords: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  ogTitle: z.string().trim().max(120).default(""),
  ogDescription: z.string().trim().max(500).default(""),
});

export const buildSeoFromCopy = async (
  { pageKey: rawKey, copy } = {},
  {
    loadCatalog = buildCatalog,
    loadSeo = (keys) => Seo.find({ pageKey: { $in: keys } }).lean(),
  } = {},
) => {
  const [pageKey] = normalizePageKeys([rawKey]);
  if (!pageKey) throw fillError("pageKey is required", { code: "NO_PAGES" });
  const parsed = seoCopySchema.safeParse(copy);
  if (!parsed.success)
    throw fillError(
      `SEO copy is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
      { code: "BAD_COPY" },
    );
  const [catalog, records] = await Promise.all([
    loadCatalog(),
    loadSeo([pageKey]),
  ]);
  const entity = catalog.find((item) => item.pageKey === pageKey);
  if (!entity)
    throw fillError(`No storefront page found for ${pageKey}`, {
      status: 404,
      code: "UNKNOWN_PAGES",
    });
  const existing = records.find((record) => record.pageKey === pageKey) || null;
  const { seo, filled } = mergeSuggestion({
    entity,
    seo: existing,
    generated: parsed.data,
    mode: "all",
    limits: REVIEWED_LIMITS,
  });
  return { existing, seo, filled };
};
