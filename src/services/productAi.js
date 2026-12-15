import { z } from "zod";
import { createClaudeJson } from "../content/providers/claude.js";
import { getSecret } from "../content/settings.js";
import { createDefaultImageService } from "../content/images/index.js";
import { stripHtml } from "./seoReadiness.js";
import { downloadTrustedFile } from "./mcp/imageInput.js";

// Add/Edit Product helpers in the CRM:
//  - "Fill with Claude": product description, keywords and the product
//    page's SEO copy, written from what staff typed. Nothing is saved here.
//  - "Create with GPT Image": a clean studio product photo, either made from
//    the staff's real photo (edit, keeps the product) or drawn from the text
//    (generate, no logos or brand text so nothing fake is shown). Runs through
//    the shared paid image service (switch, budget cap, daily limit, ledger,
//    idempotency); the picture is stored on Cloudinary, not on the product,
//    until staff save the product.

export const productAiError = (message, { status = 400, code } = {}) => {
  const error = new Error(message);
  error.statusCode = status;
  if (code) error.code = code;
  return error;
};

const clip = (value, max) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

// ---------------------------------------------------------------- Claude fill

export const PRODUCT_FILL_SYSTEM = [
  "You write product copy and SEO for AquaKart (aquakart.co.in), a",
  "Hyderabad-based Indian store for water softeners, water purifiers (RO, UV,",
  "UF), filters, spares and installation/service. Write clear, accurate,",
  "helpful copy for Indian buyers from the details given. Never invent",
  "prices, discounts, offers, stock, ratings, awards, certifications,",
  "warranty terms, capacities or specifications that are not in the",
  "details; describe only what is given or generally true for this kind of",
  "product, and stay general where details are missing.",
].join(" ");

const text = (min, max) => z.string().trim().min(min).max(max);

export const productFillSchema = z.object({
  description: text(300, 6000),
  keywords: z.array(text(2, 60)).min(5).max(15),
  seo: z.object({
    title: text(20, 70),
    description: text(80, 170),
    keywords: z.array(text(2, 60)).min(4).max(12),
    ogTitle: text(15, 90),
    ogDescription: text(50, 200),
  }),
});

const ALLOWED_TAGS = new Set([
  "p",
  "ul",
  "ol",
  "li",
  "h3",
  "h4",
  "strong",
  "em",
  "b",
  "i",
  "br",
]);

// Keeps simple formatting only: allowed tags lose their attributes, every
// other tag (scripts, links, images, styles) is removed with its markup.
export const sanitizeProductHtml = (html) =>
  String(html || "")
    .replace(/<(script|style|iframe|object)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\s*(\/?)\s*([a-z0-9]+)[^>]*>/gi, (_match, slash, tag) =>
      ALLOWED_TAGS.has(tag.toLowerCase())
        ? `<${slash}${tag.toLowerCase()}>`
        : "",
    )
    .trim();

const uniqueList = (items, max) => {
  const seen = new Set();
  return items
    .map((item) => clip(item, 60))
    .filter((item) => {
      const key = item.toLowerCase();
      if (!item || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, max);
};

export const normalizeProductInput = (body = {}) => ({
  title: clip(body.title, 200),
  brand: clip(body.brand, 80),
  category: clip(body.category, 120),
  subcategory: clip(body.subcategory, 120),
  keywords: clip(body.keywords, 600),
  sku: clip(body.sku, 80),
  description: clip(stripHtml(body.description), 2000),
  note: clip(body.note, 300),
});

export const buildProductFillPrompt = (input) => {
  const lines = [
    `Product name: ${input.title}`,
    input.brand && `Brand: ${input.brand}`,
    input.category && `Category: ${input.category}`,
    input.subcategory && `Subcategory: ${input.subcategory}`,
    input.sku && `SKU/model: ${input.sku}`,
    input.keywords && `Current keywords: ${input.keywords}`,
    input.description && `Current description / notes: ${input.description}`,
    input.note && `Note from the AquaKart team: ${input.note}`,
  ].filter(Boolean);
  return `Write the product page copy for this AquaKart product.

${lines.join("\n")}

Return JSON with:
- description: simple HTML using only <p>, <h3>, <ul>, <li>, <strong>. 180-350 words: a short intro paragraph (what it is and who it is for), a "Key features" list of 4-7 points, a "Why buy from AquaKart" or "Ideal for" part where it fits (installation and service in Hyderabad are true for AquaKart). Keep facts from the details above; do not invent specifications.
- keywords: 6-12 search terms for this product, most important first, no duplicates.
- seo.title: 45-60 characters, primary keyword first, may end with "| AquaKart".
- seo.description: 140-160 characters with a clear benefit or call to action.
- seo.keywords: 6-10 search terms people in India use.
- seo.ogTitle / seo.ogDescription: friendly text for sharing on WhatsApp, Facebook or X.`;
};

export const runProductClaudeFill = async (
  body,
  { claudeJson = createClaudeJson({ getSecret }) } = {},
) => {
  const input = normalizeProductInput(body);
  if (input.title.length < 3)
    throw productAiError("Type the product name first", {
      code: "TITLE_REQUIRED",
    });

  const result = await claudeJson({
    system: PRODUCT_FILL_SYSTEM,
    prompt: buildProductFillPrompt(input),
    schema: productFillSchema,
    maxTokens: 6000,
    effort: "medium",
  });
  const data = result.data;
  const description = sanitizeProductHtml(data.description);
  if (stripHtml(description).length < 100)
    throw productAiError("Claude's description came back empty; try again", {
      status: 502,
      code: "CLAUDE_FAILED",
    });
  return {
    description,
    keywords: uniqueList(data.keywords, 15),
    seo: {
      title: clip(data.seo.title, 70),
      description: clip(data.seo.description, 170),
      keywords: uniqueList(data.seo.keywords, 12),
      ogTitle: clip(data.seo.ogTitle, 90),
      ogDescription: clip(data.seo.ogDescription, 200),
    },
    model: result.model,
    usage: result.usage,
  };
};

// ------------------------------------------------------------ GPT Image photo

export const PRODUCT_IMAGE_MODES = Object.freeze(["cleanup", "generate"]);
const IMAGE_SIZE = "1024x1024";
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

const STUDIO_LOOK = [
  "Place it centred on a seamless pure white background with soft, even",
  "studio lighting and a soft natural shadow under it. The product fills",
  "about 80% of the square frame, in sharp focus, photorealistic. No props,",
  "no people, no added text, no watermark, no border.",
].join(" ");

export const buildProductImagePrompt = (mode, input) => {
  const name = [input.brand, input.title].filter(Boolean).join(" ");
  if (mode === "cleanup") {
    return [
      `Turn this photo of ${name || "the product"} into a clean, professional`,
      "e-commerce product photo. Keep the exact same product: shape, colours,",
      "proportions, parts, labels, logos and printed text must stay exactly as",
      "in the photo. Do not add, remove or redesign anything on the product.",
      "Remove the background and any clutter, hands or other objects.",
      STUDIO_LOOK,
    ].join(" ");
  }
  const context = clip(input.description, 300);
  return [
    `A clean, professional e-commerce product photo of ${input.title}`,
    input.category ? `(${input.category})` : "",
    `for an Indian water treatment store.${context ? ` About the product: ${context}` : ""}`,
    "Show a realistic, plain, unbranded version of this kind of product:",
    "no logos, no brand names, no labels with text.",
    STUDIO_LOOK,
  ]
    .filter(Boolean)
    .join(" ");
};

const decodeDataUrl = (value) => {
  const match = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    String(value || ""),
  );
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  if (!PHOTO_TYPES.has(mimeType))
    throw productAiError("The photo must be PNG, JPEG or WebP", {
      code: "BAD_PHOTO",
    });
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (!buffer.length || buffer.length > MAX_PHOTO_BYTES)
    throw productAiError("The photo must be under 10 MB", {
      code: "BAD_PHOTO",
    });
  return { buffer, mimeType };
};

const sniffType = (buffer) => {
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return "image/png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return "image/jpeg";
  if (
    buffer.slice(0, 4).toString() === "RIFF" &&
    buffer.slice(8, 12).toString() === "WEBP"
  )
    return "image/webp";
  return null;
};

// The staff photo: a data URL from the browser, or an existing product photo
// on Cloudinary (editing a product).
export const loadReferencePhoto = async (
  photo,
  { download = downloadTrustedFile } = {},
) => {
  const fromData = decodeDataUrl(photo);
  if (fromData) return fromData;
  if (!/^https:\/\/res\.cloudinary\.com\//i.test(String(photo || "")))
    throw productAiError("Add a product photo first", {
      code: "PHOTO_REQUIRED",
    });
  let buffer;
  try {
    const file = await download(photo, {
      trustedHosts: ["res.cloudinary.com"],
      maxBytes: MAX_PHOTO_BYTES,
      timeoutMs: 30000,
    });
    buffer = Buffer.isBuffer(file) ? file : file?.buffer;
  } catch (error) {
    throw productAiError(`Couldn't read the photo: ${error.message}`, {
      code: "BAD_PHOTO",
    });
  }
  const mimeType = buffer && sniffType(buffer);
  if (!mimeType)
    throw productAiError("The photo must be PNG, JPEG or WebP", {
      code: "BAD_PHOTO",
    });
  return { buffer, mimeType };
};

let defaultImageService;
const imageServiceOf = (deps) =>
  deps.imageService || (defaultImageService ||= createDefaultImageService());

// GET status: ready flag, problems, budget and the cost of each mode.
export const productImageStatus = async (deps = {}) => {
  const service = imageServiceOf(deps);
  const config = await service.validateConfig();
  const [generate, cleanup] = await Promise.all([
    service.estimate({ size: IMAGE_SIZE, prompt: "x".repeat(600) }),
    service.estimate({
      size: IMAGE_SIZE,
      prompt: "x".repeat(600),
      references: [{}],
    }),
  ]);
  return {
    ready: config.ready,
    problems: config.problems,
    model: config.modelLabel || config.model,
    budget: {
      remainingUsd: config.budget.remainingUsd,
      usedToday: config.budget.usedToday,
      dailyLimit: config.budget.dailyLimit,
      low: config.budget.low,
    },
    estimateUsd: { generate: generate.usd, cleanup: cleanup.usd },
  };
};

export const runProductImage = async (body = {}, deps = {}) => {
  const mode = String(body.mode || "");
  if (!PRODUCT_IMAGE_MODES.includes(mode))
    throw productAiError('mode must be "cleanup" or "generate"', {
      code: "BAD_MODE",
    });
  const requestId = String(body.requestId || "");
  if (!REQUEST_ID.test(requestId))
    throw productAiError("requestId must be 8-64 letters, digits, - or _", {
      code: "BAD_REQUEST_ID",
    });
  const input = normalizeProductInput(body);
  if (input.title.length < 3)
    throw productAiError("Type the product name first", {
      code: "TITLE_REQUIRED",
    });

  const service = imageServiceOf(deps);
  const prompt = buildProductImagePrompt(mode, input);
  const request = {
    key: `product:${mode}:${requestId}`,
    prompt,
    purpose: "product_photo",
    size: IMAGE_SIZE,
  };
  const result =
    mode === "cleanup"
      ? await service.edit({
          ...request,
          references: [await loadReferencePhoto(body.photo, deps)],
        })
      : await service.generate(request);

  return {
    mode,
    url: result.url,
    publicId: result.publicId,
    model: result.model,
    costUsd: result.costUsd,
    estimatedUsd: result.estimatedUsd,
    reused: Boolean(result.reused),
  };
};
