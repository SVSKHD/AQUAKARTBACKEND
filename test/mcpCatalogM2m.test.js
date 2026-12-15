import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBlogTools } from "../src/services/mcp/blogTools.js";
import { createCatalogTools } from "../src/services/mcp/catalogTools.js";
import { createAquakartMcpServer } from "../src/services/mcp/server.js";
import { MCP_SCOPES } from "../src/services/mcp/config.js";
import { normalizeBlogFields } from "../src/validators/mcp/blog.js";
import { normalizeGeneratedBlog } from "../src/jobs/aiBlogDrafts.js";
import {
  clone,
  createClock,
  createFakeUploader,
  createMemoryStore,
  ctxFor,
  objectId,
  pngBase64,
  runnerFor,
  testConfig,
} from "./support/mcpFakes.js";

// Storefront V3 Phase C4: MCP product and blog tools take and return the
// category/subcategory/product lists, and blog automation only *suggests*
// extra links (stored, never applied). In-memory fakes; no database.

const ALL = ctxFor([
  MCP_SCOPES.read,
  MCP_SCOPES.write,
  MCP_SCOPES.upload,
  MCP_SCOPES.productsRead,
  MCP_SCOPES.productsWrite,
]);

const SOFT = objectId();
const RO = objectId();
const AUTO = objectId(); // under SOFT
const WALL = objectId(); // under RO

const setup = () => {
  const clock = createClock();
  const store = createMemoryStore(clock);
  store.categories.set(SOFT, AUTO);
  store.categories.set(RO, WALL);
  const productDocs = [];
  Object.assign(store, {
    productDocs,
    findProduct: async (id) =>
      clone(productDocs.find((p) => p._id === id)) || null,
    findProductByTitle: async (title) =>
      clone(
        productDocs.find((p) => p.title.toLowerCase() === title.toLowerCase()),
      ) || null,
    productSkuTaken: async () => false,
    createProduct: async (doc) => {
      const saved = { _id: objectId(), ...clone(doc) };
      productDocs.push(saved);
      store.products.add(saved._id);
      return clone(saved);
    },
  });
  const runOperation = runnerFor(store, clock);
  const catalog = createCatalogTools({ store, runOperation, now: clock.now });
  const blogs = createBlogTools({
    store,
    uploader: createFakeUploader(),
    runOperation,
    config: testConfig(),
    now: clock.now,
  });
  return { store, catalog, blogs };
};

// Calls a tool through the real MCP server, so input schemas (strict) and
// output schemas are enforced.
const callTool = async ({ catalog, blogs }, name, args) => {
  const server = createAquakartMcpServer({
    blogTools: blogs,
    instagramTools: {},
    catalogTools: catalog,
    auth: ALL.auth,
    correlationId: "test-correlation-id",
    resourceMetadataUrl: "http://localhost/.well-known/x",
    log: { log() {}, error() {} },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(clientSide);
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result;
};

const productArgs = async (blogs, overrides = {}) => {
  const { media } = await blogs.uploadImage(
    {
      idempotencyKey: `upload-${Math.random()}`.slice(0, 40),
      imageBase64: pngBase64(String(Math.random())),
    },
    ALL,
  );
  return {
    idempotencyKey: `product-${Math.random()}`.slice(0, 40),
    title: `Kent Softener ${Math.random()}`.slice(0, 40),
    description: "<p>Automatic softener for the whole home.</p>",
    price: 25000,
    stock: 3,
    brand: "Kent",
    mediaIds: [media.mediaId],
    ...overrides,
  };
};

const article = () =>
  `<h2>Why it matters</h2><p>${"Hard water leaves scale on taps and heaters. ".repeat(6)}</p>`;

test("create_product: lists set every collection, first entry is the primary", async () => {
  const ctx = setup();
  const result = await callTool(
    ctx,
    "aquakart_create_product",
    await productArgs(ctx.blogs, {
      categories: [SOFT, RO],
      subCategories: [AUTO, WALL],
    }),
  );
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const saved = ctx.store.productDocs[0];
  assert.equal(saved.category, SOFT);
  assert.deepEqual(saved.categories, [SOFT, RO]);
  assert.equal(saved.subCategory, AUTO);
  assert.deepEqual(saved.subCategories, [AUTO, WALL]);

  // The single fields still work and become one-entry lists.
  await callTool(
    ctx,
    "aquakart_create_product",
    await productArgs(ctx.blogs, { category: RO, subCategory: WALL }),
  );
  assert.deepEqual(ctx.store.productDocs[1].categories, [RO]);
  assert.deepEqual(ctx.store.productDocs[1].subCategories, [WALL]);
});

test("create_product: a subcategory outside the categories and unknown links are refused", async () => {
  const ctx = setup();
  const stray = await ctx.catalog
    .createProduct(
      await productArgs(ctx.blogs, {
        categories: [SOFT],
        subCategories: [WALL],
      }),
      ALL,
    )
    .catch((error) => error);
  assert.equal(stray.code, "INVALID_REFERENCE");

  const missing = await ctx.catalog
    .createProduct(
      await productArgs(ctx.blogs, { relatedProducts: [objectId()] }),
      ALL,
    )
    .catch((error) => error);
  assert.equal(missing.code, "INVALID_REFERENCE");
  assert.equal(ctx.store.productDocs.length, 0);
});

test("get_product returns the lists and staff links through the output schema", async () => {
  const ctx = setup();
  const filter = await ctx.catalog.createProduct(
    await productArgs(ctx.blogs, { category: RO }),
    ALL,
  );
  const filterId = filter.product.productId;
  const created = await ctx.catalog.createProduct(
    await productArgs(ctx.blogs, {
      categories: [RO, SOFT],
      relatedProducts: [filterId],
      complementaryProducts: [filterId],
    }),
    ALL,
  );
  // The fake store does not populate; give it what Mongoose would return.
  const doc = ctx.store.productDocs.find(
    (p) => p._id === created.product.productId,
  );
  doc.category = { _id: RO, title: "RO" };
  doc.categories = [
    { _id: RO, title: "RO" },
    { _id: SOFT, title: "Softeners" },
  ];

  const result = await callTool(ctx, "aquakart_get_product", {
    productId: created.product.productId,
  });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const { product } = result.structuredContent;
  assert.deepEqual(
    product.categories.map((c) => c.title),
    ["RO", "Softeners"],
  );
  assert.deepEqual(product.subCategories, []);
  assert.deepEqual(product.relatedProducts, [filterId]);
  assert.deepEqual(product.complementaryProducts, [filterId]);
});

test("create/update_blog: lists are validated and returned; suggestions cannot be sent over MCP", async () => {
  const ctx = setup();
  const productId = objectId();
  ctx.store.products.add(productId);

  const created = await callTool(ctx, "aquakart_create_blog", {
    idempotencyKey: "blog-m2m-0001",
    title: "Choosing a Softener for Borewell Water",
    description: article(),
    categories: [SOFT, RO],
    subCategories: [AUTO],
    relatedProducts: [productId],
  });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  const { blogId } = created.structuredContent.blog;
  const saved = ctx.store.blogs.find((b) => b._id === blogId);
  assert.deepEqual(saved.categories, [SOFT, RO]);
  assert.deepEqual(saved.relatedProducts, [productId]);

  const got = await callTool(ctx, "aquakart_get_blog", { blogId });
  assert.equal(got.isError, undefined, JSON.stringify(got.content));
  assert.deepEqual(got.structuredContent.blog.categories, [SOFT, RO]);
  assert.deepEqual(got.structuredContent.blog.linkSuggestions, {
    categories: [],
    subCategories: [],
    relatedProducts: [],
  });

  // A subcategory under neither category is refused on update.
  const stray = await ctx.blogs
    .updateBlog(
      {
        idempotencyKey: "blog-m2m-0002",
        blogId,
        categories: [SOFT],
        subCategories: [WALL],
      },
      ALL,
    )
    .catch((error) => error);
  assert.equal(stray.code, "INVALID_REFERENCE");

  // An unknown related product is refused.
  const unknown = await ctx.blogs
    .updateBlog(
      {
        idempotencyKey: "blog-m2m-0003",
        blogId,
        relatedProducts: [objectId()],
      },
      ALL,
    )
    .catch((error) => error);
  assert.equal(unknown.code, "INVALID_REFERENCE");

  // linkSuggestions is not part of the MCP input: strict schema refuses it.
  const refused = await callTool(ctx, "aquakart_create_blog", {
    idempotencyKey: "blog-m2m-0004",
    title: "Another Softener Guide for Hyderabad",
    description: article(),
    linkSuggestions: { relatedProducts: [productId] },
  });
  assert.equal(refused.isError, true);
});

test("automation suggestions: stored on the draft for approval, never applied", async () => {
  const ctx = setup();
  const productId = objectId();
  ctx.store.products.add(productId);
  // The content automation calls the tools directly (no MCP schema).
  const { blog } = await ctx.blogs.createBlog(
    {
      idempotencyKey: "blog-m2m-0005",
      title: "Softener Salt and Regeneration Explained",
      description: article(),
      category: SOFT,
      linkSuggestions: {
        relatedProducts: [productId, productId],
        subCategories: [AUTO],
        categories: [],
        source: "content-automation",
      },
    },
    ALL,
  );
  const saved = ctx.store.blogs.find((b) => b._id === blog.blogId);
  assert.deepEqual(saved.linkSuggestions.relatedProducts, [productId]);
  assert.deepEqual(saved.linkSuggestions.subCategories, [AUTO]);
  assert.equal(saved.linkSuggestions.source, "content-automation");
  assert.ok(saved.linkSuggestions.createdAt);
  // Not applied: the live links stay as sent.
  assert.equal(saved.relatedProducts, undefined);
  assert.equal(saved.subCategories, undefined);
  assert.equal(saved.status, "draft");
});

test("normalizeBlogFields: list fields and suggestions are cleaned", () => {
  const id = objectId();
  const { blog } = normalizeBlogFields(
    {
      title: "A Long Enough Title Here",
      categories: [id, id, null],
      relatedProducts: null,
      linkSuggestions: {
        relatedProducts: Array.from({ length: 12 }, () => objectId()),
      },
    },
    { partial: true },
  );
  assert.deepEqual(blog.categories, [id]);
  assert.deepEqual(blog.relatedProducts, []);
  assert.equal(blog.linkSuggestions.relatedProducts.length, 10);
  assert.equal(blog.linkSuggestions.source, "automation");
  const none = normalizeBlogFields(
    { linkSuggestions: { relatedProducts: [] } },
    { partial: true },
  ).blog;
  assert.equal(none.linkSuggestions, undefined);
});

test("normalizeGeneratedBlog: suggestions only from the catalogue, never the primary", () => {
  const catalog = {
    categories: [{ _id: SOFT, title: "Softeners" }],
    subCategories: [
      { _id: AUTO, title: "Automatic", category: SOFT },
      { _id: WALL, title: "Wall-Mount RO", category: RO },
    ],
    products: [
      { _id: "p1", title: "8L", category: SOFT, subCategory: AUTO },
      { _id: "p2", title: "25L", category: SOFT, subCategory: AUTO },
      { _id: "p3", title: "40L", category: SOFT, subCategory: AUTO },
    ],
  };
  const base = {
    title: "Softener sizing for Hyderabad homes",
    description: `<p>${"word ".repeat(320)}</p>`,
    categoryId: SOFT,
    productId: "p1",
  };
  const { blog } = normalizeGeneratedBlog(
    {
      ...base,
      suggestedProductIds: ["p1", "p2", "made-up", "p3", "p2"],
      suggestedSubCategoryIds: [AUTO, WALL, "nope"],
    },
    catalog,
  );
  assert.equal(String(blog.product), "p1");
  assert.deepEqual(blog.linkSuggestions, {
    relatedProducts: ["p2", "p3"],
    // AUTO is the primary (filled from the product), so only WALL is left.
    subCategories: [WALL],
  });
  // Without suggestions nothing is added.
  assert.equal(
    normalizeGeneratedBlog(base, catalog).blog.linkSuggestions,
    undefined,
  );
});
