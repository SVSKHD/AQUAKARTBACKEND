import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import productRoutes from "../src/routes/product.js";
import AquaProduct from "../src/models/product.js";
import AquaCategory from "../src/models/category.js";
import AquaSubCategory from "../src/models/sub-category.js";
import AquaAdminUser from "../src/models/crm/adminUser.js";
import {
  countPerTaxonomyStages,
  parseIdList,
  productAnyCategoryFilter,
  productCategoryFilter,
  resolveProductTaxonomy,
  validateTaxonomyReferences,
} from "../src/utils/productTaxonomy.js";

// Products in several categories/subcategories (CRM product drawer).
// `category`/`subCategory` stay the primary (first) entry. Models are mocked.

const CAT_A = "6528debce9e8a06a49a23b2a";
const CAT_B = "6528debce9e8a06a49a23b2b";
const CAT_C = "6528debce9e8a06a49a23b2c";
const SUB_A1 = "6acd88dbabf4d4bcba7e1ca1";
const SUB_B1 = "6acd88dbabf4d4bcba7e1cb1";
const SUB_C1 = "6acd88dbabf4d4bcba7e1cc1";
const PRODUCT_ID = "6600000000000000000000aa";
const SUB_PARENT = { [SUB_A1]: CAT_A, [SUB_B1]: CAT_B, [SUB_C1]: CAT_C };

// ── parsing and resolving ───────────────────────────────────────────────

test("parseIdList reads arrays, JSON strings, comma lists and populated refs", () => {
  assert.equal(parseIdList(undefined), undefined);
  assert.deepEqual(parseIdList(null), []);
  assert.deepEqual(parseIdList(""), []);
  assert.deepEqual(parseIdList([CAT_A, CAT_B, CAT_A]), [CAT_A, CAT_B]);
  assert.deepEqual(parseIdList(JSON.stringify([CAT_B, CAT_A])), [CAT_B, CAT_A]);
  assert.deepEqual(parseIdList(`${CAT_A}, ${CAT_B}`), [CAT_A, CAT_B]);
  assert.deepEqual(parseIdList([{ _id: CAT_A, title: "Softeners" }, ""]), [
    CAT_A,
  ]);
  assert.deepEqual(parseIdList(new mongoose.Types.ObjectId(CAT_C)), [CAT_C]);
});

test("a list from the CRM becomes the lists, the first entry the primary", () => {
  const { set } = resolveProductTaxonomy({
    category_ids: [CAT_B, CAT_A],
    subcategory_ids: [SUB_A1],
  });
  assert.deepEqual(set, {
    categories: [CAT_B, CAT_A],
    category: CAT_B,
    subCategories: [SUB_A1],
    subCategory: SUB_A1,
  });
});

test("a primary sent with the list is moved to the front", () => {
  const { set } = resolveProductTaxonomy({
    categories: [CAT_A, CAT_B],
    category: CAT_B,
  });
  assert.deepEqual(set.categories, [CAT_B, CAT_A]);
  assert.equal(set.category, CAT_B);
});

test("empty lists clear everything", () => {
  const { set } = resolveProductTaxonomy(
    { category_ids: [], subcategory_ids: [] },
    { category: CAT_A, categories: [CAT_A, CAT_B], subCategory: SUB_A1 },
  );
  assert.deepEqual(set, {
    categories: [],
    category: null,
    subCategories: [],
    subCategory: null,
  });
});

test("a single field alone swaps the primary and keeps the extra entries", () => {
  const product = {
    category: CAT_A,
    categories: [CAT_A, CAT_B],
    subCategory: SUB_A1,
    subCategories: [SUB_A1, SUB_B1],
  };
  // Older CRM tab: sends the primary it shows, unchanged.
  assert.deepEqual(
    resolveProductTaxonomy({ category_id: CAT_A }, product).set.categories,
    [CAT_A, CAT_B],
  );
  // Different primary: replaces A, keeps B.
  assert.deepEqual(
    resolveProductTaxonomy({ category: CAT_C }, product).set.categories,
    [CAT_C, CAT_B],
  );
  // Empty single value: no category at all, as before.
  assert.deepEqual(
    resolveProductTaxonomy({ category_id: "" }, product).set.categories,
    [],
  );
});

test("nothing sent leaves the taxonomy untouched; old products read their single fields", () => {
  const legacy = { category: CAT_A, subCategory: SUB_A1 };
  const result = resolveProductTaxonomy({ title: "x" }, legacy);
  assert.deepEqual(result.set, {});
  assert.deepEqual(result.categories, [CAT_A]);
  assert.deepEqual(result.subCategories, [SUB_A1]);
});

// ── reference validation ────────────────────────────────────────────────

const lookups = {
  findCategories: async (ids) =>
    ids
      .filter((id) => [CAT_A, CAT_B, CAT_C].includes(id))
      .map((_id) => ({ _id })),
  findSubCategories: async (ids) =>
    ids
      .filter((id) => SUB_PARENT[id])
      .map((_id) => ({
        _id,
        title: `Sub ${_id.slice(-2)}`,
        category: SUB_PARENT[_id],
      })),
};

test("subcategories from any selected category are accepted", async () => {
  const errors = await validateTaxonomyReferences(
    { categories: [CAT_A, CAT_B], subCategories: [SUB_A1, SUB_B1] },
    lookups,
  );
  assert.deepEqual(errors, {});
});

test("rejects unknown ids, stray subcategories and subcategories without a category", async () => {
  assert.equal(
    (
      await validateTaxonomyReferences(
        { categories: [CAT_A, "6528debce9e8a06a49a23bff"], subCategories: [] },
        lookups,
      )
    ).category,
    "Category not found",
  );
  assert.match(
    (
      await validateTaxonomyReferences(
        { categories: [CAT_A], subCategories: [SUB_A1, SUB_C1] },
        lookups,
      )
    ).subCategory,
    /"Sub c1" does not belong to a selected category/,
  );
  assert.equal(
    (
      await validateTaxonomyReferences(
        { categories: [], subCategories: [SUB_A1] },
        lookups,
      )
    ).category,
    "Category is required when subcategory is selected",
  );
  assert.equal(
    (
      await validateTaxonomyReferences(
        { categories: ["nope"], subCategories: [] },
        lookups,
      )
    ).category,
    "Invalid category id",
  );
});

// ── query helpers ───────────────────────────────────────────────────────

test("category queries match the primary field or the list", () => {
  const filter = productCategoryFilter(CAT_A);
  assert.equal(String(filter.$or[0].category), CAT_A);
  assert.equal(String(filter.$or[1].categories), CAT_A);
  const any = productAnyCategoryFilter([CAT_A, CAT_B]);
  assert.deepEqual(any.$or[0].category.$in.map(String), [CAT_A, CAT_B]);
  assert.deepEqual(any.$or[1].categories.$in.map(String), [CAT_A, CAT_B]);
  const stages = countPerTaxonomyStages("category", "categories");
  assert.deepEqual(stages.at(-1), { $group: { _id: "$ids", n: { $sum: 1 } } });
});

// ── PUT /product-update/:id (the CRM call) ──────────────────────────────

const startApp = async (t) => {
  process.env.JWT_SECRET =
    process.env.JWT_SECRET || "test-secret-for-product-taxonomy";
  const app = express();
  app.use(express.json());
  app.use("/v1", productRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/v1`;
};

const chain = (rows) => ({ select: () => ({ lean: async () => rows }) });

const mockModels = (t, product) => {
  const adminId = "64b0000000000000000000aa";
  t.mock.method(AquaAdminUser, "findById", () => ({
    populate: async () => ({ _id: adminId, role: 1, status: "active" }),
  }));
  t.mock.method(AquaProduct, "findById", async (id) =>
    id === PRODUCT_ID
      ? { _id: PRODUCT_ID, photos: [], arPhotos: [], ...product }
      : null,
  );
  t.mock.method(AquaCategory, "find", ({ _id }) =>
    chain(
      _id.$in
        .filter((id) => [CAT_A, CAT_B, CAT_C].includes(id))
        .map((id) => ({ _id: id })),
    ),
  );
  t.mock.method(AquaSubCategory, "find", ({ _id }) =>
    chain(
      _id.$in
        .filter((id) => SUB_PARENT[id])
        .map((id) => ({ _id: id, title: "Sub", category: SUB_PARENT[id] })),
    ),
  );
  const updates = [];
  t.mock.method(AquaProduct, "findByIdAndUpdate", async (id, data) => {
    updates.push({ id, data });
    return { _id: id, ...data, populate: async () => {} };
  });
  return { token: jwt.sign({ _id: adminId }, process.env.JWT_SECRET), updates };
};

const put = (base, token, body) =>
  fetch(`${base}/product-update/${PRODUCT_ID}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

test("CRM update saves several categories and subcategories", async (t) => {
  const base = await startApp(t);
  const { token, updates } = mockModels(t, {
    category: CAT_A,
    subCategory: SUB_A1,
  });
  const response = await put(base, token, {
    title: "Kent Softener",
    category_id: CAT_B,
    category_ids: [CAT_B, CAT_A],
    subcategory_id: SUB_B1,
    subcategory_ids: [SUB_B1, SUB_A1],
  });
  assert.equal(response.status, 200);
  const data = updates[0].data;
  assert.deepEqual(data.categories, [CAT_B, CAT_A]);
  assert.equal(data.category, CAT_B);
  assert.deepEqual(data.subCategories, [SUB_B1, SUB_A1]);
  assert.equal(data.subCategory, SUB_B1);
  for (const key of [
    "category_id",
    "category_ids",
    "subcategory_id",
    "subcategory_ids",
  ]) {
    assert.equal(key in data, false, key);
  }
});

test("CRM update with a subcategory outside the chosen categories is refused", async (t) => {
  const base = await startApp(t);
  const { token, updates } = mockModels(t, { category: CAT_A });
  const response = await put(base, token, {
    category_ids: [CAT_A],
    subcategory_ids: [SUB_C1],
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.message, "Invalid product category mapping");
  assert.match(body.errors.subCategory, /does not belong/);
  assert.equal(updates.length, 0);
});

test("an update without taxonomy fields leaves the categories alone", async (t) => {
  const base = await startApp(t);
  const { token, updates } = mockModels(t, {
    category: CAT_A,
    categories: [CAT_A, CAT_B],
  });
  const response = await put(base, token, { stock: 4 });
  assert.equal(response.status, 200);
  for (const key of [
    "category",
    "categories",
    "subCategory",
    "subCategories",
  ]) {
    assert.equal(key in updates[0].data, false, key);
  }
});

test("an older CRM tab sending only category_id keeps the extra categories", async (t) => {
  const base = await startApp(t);
  const { token, updates } = mockModels(t, {
    category: CAT_A,
    categories: [CAT_A, CAT_B],
  });
  const response = await put(base, token, {
    category_id: CAT_A,
    subcategory_id: "",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(updates[0].data.categories, [CAT_A, CAT_B]);
  assert.deepEqual(updates[0].data.subCategories, []);
  assert.equal(updates[0].data.subCategory, null);
});

test("malformed ids in the list fail validation before any lookup", async (t) => {
  const base = await startApp(t);
  const { token, updates } = mockModels(t, {});
  const response = await put(base, token, { category_ids: [CAT_A, "bad"] });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).errors.category, "Invalid category id");
  assert.equal(updates.length, 0);
});
