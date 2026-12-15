import test from "node:test";
import assert from "node:assert/strict";
import {
  buildProductFillPrompt,
  buildProductImagePrompt,
  loadReferencePhoto,
  normalizeProductInput,
  productImageStatus,
  runProductClaudeFill,
  runProductImage,
  sanitizeProductHtml,
} from "../src/services/productAi.js";
import { aiFailureResponse } from "../src/utils/aiHttpErrors.js";
import { buildSeoFromCopy } from "../src/services/seoClaudeFill.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const pngDataUrl = `data:image/png;base64,${PNG.toString("base64")}`;

const reply = {
  description:
    '<p onclick="x()">The AquaSoft 20L is an automatic water softener for homes with hard borewell water in Hyderabad and across India.</p><script>alert(1)</script><h3>Key features</h3><ul><li><a href="https://evil">Automatic regeneration</a></li><li>Protects taps, geysers and bathroom fittings from scale</li></ul><img src="x">',
  keywords: [
    "water softener",
    "Water Softener",
    "hard water softener",
    "automatic softener",
    "softener for home",
  ],
  seo: {
    title: "AquaSoft 20L Automatic Water Softener | AquaKart",
    description:
      "Buy the AquaSoft 20L automatic water softener for hard water with installation in Hyderabad by AquaKart. Book a free water test today.",
    keywords: [
      "water softener",
      "hard water",
      "softener hyderabad",
      "automatic softener",
    ],
    ogTitle: "Soft water for your whole home",
    ogDescription:
      "The AquaSoft 20L automatic softener, installed by AquaKart in Hyderabad.",
  },
};

test("HTML is reduced to simple formatting", () => {
  const html = sanitizeProductHtml(reply.description);
  assert.doesNotMatch(html, /script|onclick|<a|href|<img/);
  assert.match(
    html,
    /<h3>Key features<\/h3><ul><li>Automatic regeneration<\/li>/,
  );
});

test("prompt carries the form details and strips HTML from the description", () => {
  const prompt = buildProductFillPrompt(
    normalizeProductInput({
      title: "AquaSoft 20L",
      brand: "AquaSoft",
      category: "Water Softeners",
      description: "<p>Old <b>text</b></p>",
      note: "mention apartments",
    }),
  );
  assert.match(prompt, /Brand: AquaSoft/);
  assert.match(prompt, /Category: Water Softeners/);
  assert.match(prompt, /Current description \/ notes: Old text/);
  assert.match(prompt, /mention apartments/);
});

test("fill: one Claude call, clean HTML and de-duplicated keywords", async () => {
  const calls = [];
  const result = await runProductClaudeFill(
    { title: "AquaSoft 20L", brand: "AquaSoft" },
    {
      claudeJson: async (request) => {
        calls.push(request);
        return { data: reply, model: "claude-haiku-5-5", usage: {} };
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.doesNotMatch(result.description, /script/);
  assert.deepEqual(result.keywords.slice(0, 2), [
    "water softener",
    "hard water softener",
  ]);
  assert.equal(result.seo.title, reply.seo.title);
});

test("fill: needs a product name before calling Claude", async () => {
  let called = false;
  await assert.rejects(
    runProductClaudeFill(
      { title: " " },
      { claudeJson: async () => (called = true) },
    ),
    { code: "TITLE_REQUIRED" },
  );
  assert.equal(called, false);
});

test("image prompts: clean-up keeps the product, text-only bans logos", () => {
  const input = normalizeProductInput({
    title: "AquaSoft 20L",
    brand: "AquaSoft",
    category: "Water Softeners",
  });
  assert.match(
    buildProductImagePrompt("cleanup", input),
    /Keep the exact same product/,
  );
  assert.match(
    buildProductImagePrompt("cleanup", input),
    /pure white background/,
  );
  assert.match(
    buildProductImagePrompt("generate", input),
    /no logos, no brand names/,
  );
});

test("reference photo: data URL accepted, other hosts refused", async () => {
  const photo = await loadReferencePhoto(pngDataUrl);
  assert.equal(photo.mimeType, "image/png");
  await assert.rejects(loadReferencePhoto("https://evil.example/x.png"), {
    code: "PHOTO_REQUIRED",
  });
  await assert.rejects(loadReferencePhoto("data:image/gif;base64,R0lG"), {
    code: "BAD_PHOTO",
  });
  const fromCloudinary = await loadReferencePhoto(
    "https://res.cloudinary.com/x/image/upload/p.png",
    { download: async () => PNG },
  );
  assert.equal(fromCloudinary.mimeType, "image/png");
});

const fakeImages = (calls) => ({
  validateConfig: async () => ({
    ready: true,
    problems: [],
    model: "gpt-image-2.6-flare",
    modelLabel: "GPT Image 2.6 Flare",
    budget: { remainingUsd: 40, usedToday: 1, dailyLimit: 10, low: false },
  }),
  estimate: async ({ references = [] }) => ({
    usd: references.length ? 0.05 : 0.04,
  }),
  edit: async (request) => {
    calls.push(["edit", request]);
    return {
      url: "https://res.cloudinary.com/a.webp",
      publicId: "a",
      model: "m",
      costUsd: 0.05,
      estimatedUsd: 0.05,
    };
  },
  generate: async (request) => {
    calls.push(["generate", request]);
    return {
      url: "https://res.cloudinary.com/b.webp",
      publicId: "b",
      model: "m",
      costUsd: 0.04,
      estimatedUsd: 0.04,
      reused: true,
    };
  },
});

test("image: clean-up sends the photo as a reference with an idempotency key", async () => {
  const calls = [];
  const result = await runProductImage(
    {
      mode: "cleanup",
      requestId: "req_12345678",
      title: "AquaSoft 20L",
      photo: pngDataUrl,
    },
    { imageService: fakeImages(calls) },
  );
  assert.equal(calls[0][0], "edit");
  assert.equal(calls[0][1].key, "product:cleanup:req_12345678");
  assert.equal(calls[0][1].references.length, 1);
  assert.equal(calls[0][1].size, "1024x1024");
  assert.equal(result.publicId, "a");
});

test("image: generate needs no photo; bad mode/id/name refused before paying", async () => {
  const calls = [];
  const images = fakeImages(calls);
  const result = await runProductImage(
    { mode: "generate", requestId: "req_12345678", title: "AquaSoft 20L" },
    { imageService: images },
  );
  assert.equal(result.reused, true);
  for (const [body, code] of [
    [{ mode: "x", requestId: "req_12345678", title: "Abc" }, "BAD_MODE"],
    [{ mode: "generate", requestId: "short", title: "Abc" }, "BAD_REQUEST_ID"],
    [
      { mode: "generate", requestId: "req_12345678", title: "" },
      "TITLE_REQUIRED",
    ],
    [
      { mode: "cleanup", requestId: "req_12345678", title: "Abc" },
      "PHOTO_REQUIRED",
    ],
  ])
    await assert.rejects(runProductImage(body, { imageService: images }), {
      code,
    });
  assert.equal(calls.length, 1);
});

test("image status reports readiness, budget and both prices", async () => {
  const status = await productImageStatus({ imageService: fakeImages([]) });
  assert.equal(status.ready, true);
  assert.deepEqual(status.estimateUsd, { generate: 0.04, cleanup: 0.05 });
  assert.equal(status.model, "GPT Image 2.6 Flare");
});

test("AI failures map to HTTP codes the CRM explains", () => {
  const imageOff = Object.assign(new Error("off"), {
    name: "ImageGenerationError",
    code: "PENDING_CONFIGURATION",
    billed: "no",
  });
  assert.deepEqual(
    [aiFailureResponse(imageOff).status, aiFailureResponse(imageOff).body.code],
    [503, "IMAGES_OFF"],
  );
  const claudeKey = Object.assign(new Error("no key"), {
    name: "ProviderError",
    code: "NOT_CONFIGURED",
  });
  assert.equal(aiFailureResponse(claudeKey).body.code, "CLAUDE_NOT_CONFIGURED");
  assert.equal(aiFailureResponse(new Error("other")), null);
});

test("reviewed SEO copy keeps staff-length text and builds page fields", async () => {
  const entity = {
    entityType: "product",
    entityId: "p1",
    title: "AquaSoft 20L",
    pageKey: "product.aquasoft-20l",
    route: "/product/aquasoft-20l",
    source: {
      photos: [{ secure_url: "https://res.cloudinary.com/p.jpg" }],
      price: 100,
    },
  };
  const longDescription = "x ".repeat(120).trim();
  const { seo, existing } = await buildSeoFromCopy(
    {
      pageKey: "Product.AquaSoft-20L",
      copy: { title: "Short", description: longDescription, keywords: ["a"] },
    },
    { loadCatalog: async () => [entity], loadSeo: async () => [] },
  );
  assert.equal(existing, null);
  assert.equal(seo.title, "Short");
  assert.equal(seo.description, longDescription);
  assert.equal(seo.ogImage, "https://res.cloudinary.com/p.jpg");
  assert.equal(seo.schemaJson["@type"], "Product");
  await assert.rejects(
    buildSeoFromCopy(
      { pageKey: "product.nope", copy: { title: "T" } },
      { loadCatalog: async () => [entity], loadSeo: async () => [] },
    ),
    { code: "UNKNOWN_PAGES" },
  );
});
