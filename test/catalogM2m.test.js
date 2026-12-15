import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import blogRoutes from "../src/routes/blog.js";
import subCategoryRoutes from "../src/routes/sub-category.js";
import AquaBlog from "../src/models/blog.js";
import AquaCategory from "../src/models/category.js";
import AquaSubCategory from "../src/models/sub-category.js";
import AquaProduct from "../src/models/product.js";
import AquaAdminUser from "../src/models/crm/adminUser.js";
import { mongoStore } from "../src/services/mcp/store.js";
import {
  resolveBlogTaxonomy,
  touchesBlogTaxonomy,
  unlinkProductFromBlogs,
} from "../src/utils/productTaxonomy.js";

// Storefront V3 Phase C1: blogs carry categories[], subCategories[] and
// relatedProducts[] beside the single fields, every writer keeps them in
// step, and deletes or moves cannot leave blogs pointing at nothing.

const SOFT = "6528debce9e8a06a49a23b2c";
const RO = "6528debce9e8a06a49a23b2d";
const AUTO = "6acd88dbabf4d4bcba7e1cf3"; // under SOFT
const WALL = "6533f07c7986c193b3c620d2"; // under RO
const P25 = "67b238ad6f4c5b8663b202f9";
const P40 = "67b238ad6f4c5b8663b202fa";
const BLOG = "6b207c3e9bb446e2abc71f38";

test("blog: single fields move the lists; lists replace them; product leads relatedProducts", () => {
  const blog = {
    category: SOFT,
    categories: [SOFT, RO],
    subCategory: AUTO,
    subCategories: [AUTO],
    product: P25,
    relatedProducts: [P25, P40],
  };
  // The CRM changes only the primary product: it replaces the old primary.
  assert.deepEqual(resolveBlogTaxonomy({ product: P40 }, blog).set, {
    relatedProducts: [P40],
    product: P40,
  });
  assert.deepEqual(
    resolveBlogTaxonomy(
      { product: P25 },
      { ...blog, product: P40, relatedProducts: [P40, P25] },
    ).set,
    { relatedProducts: [P25], product: P25 },
  );
  // A full list replaces; the first entry becomes the primary.
  assert.deepEqual(
    resolveBlogTaxonomy({ relatedProducts: [P40, P25] }, blog).set,
    {
      relatedProducts: [P40, P25],
      product: P40,
    },
  );
  // A blog saved before the lists existed reads its single fields.
  assert.deepEqual(
    resolveBlogTaxonomy({ category: RO }, { category: SOFT, product: P25 }).set,
    { categories: [RO], category: RO },
  );
  // Nothing sent: nothing set.
  assert.deepEqual(resolveBlogTaxonomy({ title: "x" }, blog).set, {});
  assert.equal(touchesBlogTaxonomy({ title: "x" }), false);
  assert.equal(touchesBlogTaxonomy({ product: null }), true);
});

const startApp = async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-m2m";
  const app = express();
  app.use(express.json());
  app.use("/v1", blogRoutes);
  app.use("/v1", subCategoryRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  t.mock.method(AquaAdminUser, "findById", () => ({
    populate: async () => ({
      _id: "64b0000000000000000000aa",
      role: 1,
      status: "active",
    }),
  }));
  const token = jwt.sign(
    { _id: "64b0000000000000000000aa" },
    process.env.JWT_SECRET,
  );
  return (method, path, body) =>
    fetch(`http://127.0.0.1:${server.address().port}/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
};

const lean = (rows) => () => ({ select: () => ({ lean: async () => rows }) });

const mockTaxonomy = (t) => {
  t.mock.method(AquaCategory, "find", lean([{ _id: SOFT }, { _id: RO }]));
  t.mock.method(
    AquaSubCategory,
    "find",
    lean([
      { _id: AUTO, title: "Automatic Softeners", category: SOFT },
      { _id: WALL, title: "Wall-Mount-Ro-Purifiers", category: RO },
    ]),
  );
  t.mock.method(AquaCategory, "exists", async () => true);
  t.mock.method(
    AquaProduct,
    "countDocuments",
    async (filter) => filter._id.$in.length,
  );
};

test("REST blog update from the CRM keeps the lists in step and validates them", async (t) => {
  const call = await startApp(t);
  mockTaxonomy(t);
  t.mock.method(AquaBlog, "findById", () => ({
    lean: async () => ({
      _id: BLOG,
      category: SOFT,
      categories: [SOFT, RO],
      subCategory: AUTO,
      subCategories: [AUTO, WALL],
      product: P25,
      relatedProducts: [P25],
      titleImages: [],
      photos: [],
    }),
  }));
  let saved;
  t.mock.method(AquaBlog, "findByIdAndUpdate", (id, payload) => {
    saved = payload;
    return { populate: async () => ({ _id: id, ...payload }) };
  });

  // The CRM sends only the single fields (often the whole loaded blog).
  const response = await call("PUT", `blog-update/${BLOG}`, {
    title: "Softener sizing",
    category: { _id: SOFT, title: "Softeners" },
    subCategory: AUTO,
    product: P40,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(saved.categories, [SOFT, RO]);
  assert.deepEqual(saved.subCategories, [AUTO, WALL]);
  assert.deepEqual(saved.relatedProducts, [P40]);
  assert.equal(saved.product, P40);
  assert.equal(saved.title, "Softener sizing");

  // A subcategory outside every selected category is refused.
  const stray = await call("PUT", `blog-update/${BLOG}`, {
    categories: [SOFT],
    subCategories: [WALL],
  });
  assert.equal(stray.status, 400);
  assert.match((await stray.json()).message, /does not belong/);
});

test("REST blog create without lists writes them from the single fields", async (t) => {
  const call = await startApp(t);
  mockTaxonomy(t);
  t.mock.method(AquaSubCategory, "findById", () => ({
    select: () => ({ lean: async () => ({ category: SOFT }) }),
  }));
  let created;
  t.mock.method(AquaBlog, "create", async (payload) => {
    created = payload;
    return { ...payload, populate: async () => {} };
  });
  const response = await call("POST", "blog-add", {
    title: "Hard water at home",
    description: "<p>Body</p>",
    category: SOFT,
    subCategory: AUTO,
    product: P25,
  });
  assert.equal(response.status, 201);
  assert.deepEqual(created.categories, [SOFT]);
  assert.deepEqual(created.subCategories, [AUTO]);
  assert.deepEqual(created.relatedProducts, [P25]);
});

test("MCP store: blog create and single-field updates keep the lists in step", async (t) => {
  let createdDoc;
  t.mock.method(AquaBlog, "create", async (doc) => {
    createdDoc = doc;
    return { _id: BLOG };
  });
  t.mock.method(AquaBlog, "findById", () => ({
    select: () => ({
      lean: async () => ({
        _id: BLOG,
        category: SOFT,
        categories: [SOFT, RO],
        product: P25,
      }),
    }),
  }));
  await mongoStore.createBlog({ title: "Draft", category: SOFT, product: P25 });
  assert.deepEqual(createdDoc.categories, [SOFT]);
  assert.deepEqual(createdDoc.relatedProducts, [P25]);

  let update;
  t.mock.method(AquaBlog, "findOneAndUpdate", (filter, change) => {
    update = change;
    return { select: () => ({ lean: async () => ({ _id: BLOG }) }) };
  });
  await mongoStore.updateBlog(
    BLOG,
    { status: "draft" },
    { $set: { category: RO } },
  );
  assert.deepEqual(update.$set.categories, [RO]);
  assert.equal(update.$set.category, RO);

  // A change that does not touch taxonomy passes through untouched.
  await mongoStore.updateBlog(BLOG, {}, { $set: { title: "New" } });
  assert.deepEqual(update, { $set: { title: "New" } });
});

test("REST subcategory cannot move to another category while products or blogs use it", async (t) => {
  const call = await startApp(t);
  t.mock.method(AquaSubCategory, "findById", async () => ({
    _id: AUTO,
    title: "Automatic Softeners",
    category: SOFT,
    photos: [],
  }));
  t.mock.method(AquaCategory, "exists", async () => true);
  let products = 0;
  let blogs = 1;
  t.mock.method(AquaProduct, "countDocuments", async () => products);
  t.mock.method(AquaBlog, "countDocuments", async () => blogs);
  t.mock.method(AquaSubCategory, "findByIdAndUpdate", () => ({
    populate: async () => ({ _id: AUTO, category: RO }),
  }));

  const blocked = await call("PUT", `subcategory-update/${AUTO}`, {
    category: RO,
  });
  assert.equal(blocked.status, 409);
  assert.deepEqual((await blocked.json()).counts, { products: 0, blogs: 1 });

  // Same parent, or nothing using it: allowed.
  assert.equal(
    (
      await call("PUT", `subcategory-update/${AUTO}`, {
        category: SOFT,
        description: "x",
      })
    ).status,
    200,
  );
  blogs = 0;
  products = 0;
  assert.equal(
    (await call("PUT", `subcategory-update/${AUTO}`, { category: RO })).status,
    200,
  );
});

test("deleting a product unlinks it from blogs and promotes the next related product", async () => {
  const calls = [];
  const Blog = {
    updateMany: async (filter, update, options) =>
      calls.push({ filter, update, options }),
  };
  await unlinkProductFromBlogs(Blog, P25);
  assert.equal(String(calls[0].filter.relatedProducts), P25);
  assert.equal(String(calls[0].update.$pull.relatedProducts), P25);
  assert.equal(String(calls[1].filter.product), P25);
  // Mongoose 9 rejects an update pipeline without this option (the delete
  // then failed after the product was already gone).
  assert.deepEqual(calls[1].options, { updatePipeline: true });
  assert.deepEqual(calls[1].update, [
    {
      $set: {
        product: {
          $ifNull: [
            { $arrayElemAt: [{ $ifNull: ["$relatedProducts", []] }, 0] },
            null,
          ],
        },
      },
    },
  ]);
});
