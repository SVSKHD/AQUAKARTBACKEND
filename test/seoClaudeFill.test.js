import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_FILL_PAGES,
  buildFillPrompt,
  buildSchemaJson,
  mergeSuggestion,
  runSeoClaudeFill,
  seoFillSchema,
} from "../src/services/seoClaudeFill.js";

const product = {
  entityType: "product",
  entityId: "p1",
  title: "AquaSoft 20L Water Softener",
  pageKey: "product.aquasoft-20l",
  route: "/product/aquasoft-20l",
  source: {
    brand: "AquaSoft",
    price: 24999,
    category: "c1",
    description: "<p>Automatic <b>softener</b> for hard water.</p>",
    photos: [{ secure_url: "https://res.cloudinary.com/x/aquasoft.jpg" }],
  },
};
const category = {
  entityType: "category",
  entityId: "c1",
  title: "Water Softeners",
  pageKey: "category.water-softeners",
  route: "/category/Water%20Softeners",
  source: {},
};
const contact = {
  entityType: "static",
  entityId: "contact",
  title: "Contact",
  pageKey: "contact",
  route: "/contact",
  source: null,
};

const generated = (pageKey, extra = {}) => ({
  pageKey,
  title: "Automatic Water Softener 20L for Hard Water | AquaKart",
  description:
    "Buy the AquaSoft 20L automatic water softener for hard water in Hyderabad with installation support from AquaKart. Book a free water test today.",
  keywords: [
    "water softener",
    "Water Softener",
    "hard water softener",
    "automatic softener",
  ],
  ogTitle: "Say goodbye to hard water with AquaSoft",
  ogDescription:
    "Soft water for your whole home: the AquaSoft 20L automatic softener, installed by AquaKart in Hyderabad.",
  ...extra,
});

test("needs-SEO page gets every field, with page data for URL, image and schema", () => {
  const { seo, filled } = mergeSuggestion({
    entity: product,
    seo: null,
    generated: generated(product.pageKey),
  });
  assert.equal(seo.pageKey, "product.aquasoft-20l");
  assert.equal(seo.canonicalUrl, "https://aquakart.co.in/product/aquasoft-20l");
  assert.equal(seo.robots, "index,follow");
  assert.equal(seo.ogImage, "https://res.cloudinary.com/x/aquasoft.jpg");
  assert.equal(seo.twitterTitle, seo.ogTitle);
  assert.deepEqual(seo.keywords, [
    "water softener",
    "hard water softener",
    "automatic softener",
  ]);
  assert.equal(seo.schemaJson["@type"], "Product");
  assert.equal(seo.schemaJson.offers.price, "24999");
  assert.equal(seo.active, true);
  assert.ok(filled.includes("title") && filled.includes("schemaJson"));
});

test("missing mode keeps hand-written values and fills only the gaps", () => {
  const existing = {
    _id: "s1",
    pageKey: product.pageKey,
    route: product.route,
    title: "Hand written title",
    description: "",
    keywords: ["kept keyword"],
    robots: "noindex,follow",
    canonicalUrl: "https://aquakart.co.in/custom",
    ogTitle: "",
    active: false,
  };
  const { seo, filled } = mergeSuggestion({
    entity: product,
    seo: existing,
    generated: generated(product.pageKey),
  });
  assert.equal(seo.title, "Hand written title");
  assert.deepEqual(seo.keywords, ["kept keyword"]);
  assert.equal(seo.robots, "noindex,follow");
  assert.equal(seo.canonicalUrl, "https://aquakart.co.in/custom");
  assert.equal(seo.active, false);
  assert.ok(seo.description.startsWith("Buy the AquaSoft"));
  assert.ok(!filled.includes("title") && filled.includes("description"));
});

test("all mode rewrites the copy but never robots or a set canonical", () => {
  const { seo, filled } = mergeSuggestion({
    entity: product,
    seo: {
      title: "Old",
      description: "Old description",
      keywords: ["old"],
      robots: "noindex",
      canonicalUrl: "https://aquakart.co.in/custom",
    },
    generated: generated(product.pageKey),
    mode: "all",
  });
  assert.notEqual(seo.title, "Old");
  assert.notDeepEqual(seo.keywords, ["old"]);
  assert.equal(seo.robots, "noindex");
  assert.equal(seo.canonicalUrl, "https://aquakart.co.in/custom");
  assert.ok(!filled.includes("robots"));
});

test("static pages without a picture are flagged and get WebPage schema", () => {
  const schema = buildSchemaJson(contact, {
    description: "Reach us",
    image: "",
  });
  assert.equal(schema["@type"], "WebPage");
  assert.equal(schema.image, undefined);
  assert.equal(
    buildSchemaJson(category, { description: "x" })["@type"],
    "CollectionPage",
  );
});

test("prompt carries page content, category and the team's note", () => {
  const prompt = buildFillPrompt(
    [{ entity: product, seo: null, categoryTitle: "Water Softeners" }],
    "Focus on apartments",
  );
  assert.match(prompt, /Automatic softener for hard water/);
  assert.match(prompt, /category: Water Softeners/);
  assert.match(prompt, /Focus on apartments/);
  assert.doesNotMatch(prompt, /<p>/);
});

test("schema accepts a normal reply and rejects a too-short title", () => {
  assert.ok(seoFillSchema.safeParse({ pages: [generated("x")] }).success);
  assert.ok(
    !seoFillSchema.safeParse({ pages: [generated("x", { title: "Short" })] })
      .success,
  );
});

const deps = (reply, calls = []) => ({
  loadCatalog: async () => [product, category, contact],
  loadSeo: async () => [],
  claudeJson: async (request) => {
    calls.push(request);
    return { data: reply, model: "claude-haiku-5-5", usage: {} };
  },
});

test("run: one Claude call, unknown and skipped pages reported, nothing saved", async () => {
  const calls = [];
  const result = await runSeoClaudeFill(
    { pageKeys: [" Product.AquaSoft-20L ", "contact", "nope", "contact"] },
    deps({ pages: [generated(product.pageKey)] }, calls),
  );
  assert.equal(calls.length, 1);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].pageKey, product.pageKey);
  assert.deepEqual(result.failed.map((item) => item.pageKey).sort(), [
    "contact",
    "nope",
  ]);
});

test("run: rejects empty, oversized and unknown-only requests before calling Claude", async () => {
  const calls = [];
  await assert.rejects(
    runSeoClaudeFill({ pageKeys: [] }, deps({ pages: [] }, calls)),
    { code: "NO_PAGES" },
  );
  await assert.rejects(
    runSeoClaudeFill(
      {
        pageKeys: Array.from({ length: MAX_FILL_PAGES + 1 }, (_, i) => `p${i}`),
      },
      deps({ pages: [] }, calls),
    ),
    { code: "TOO_MANY_PAGES" },
  );
  await assert.rejects(
    runSeoClaudeFill({ pageKeys: ["nope"] }, deps({ pages: [] }, calls)),
    { code: "UNKNOWN_PAGES" },
  );
  await assert.rejects(
    runSeoClaudeFill(
      { pageKeys: ["contact"], mode: "x" },
      deps({ pages: [] }, calls),
    ),
    { code: "BAD_MODE" },
  );
  assert.equal(calls.length, 0);
});
