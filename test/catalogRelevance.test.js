import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
  orderCollectionProducts,
  pickComplementaryProducts,
  rankCollectionGuides,
  rankProductGuides,
  rankRelatedProducts,
} from "../src/services/catalogRelevance.js";
import {
  resolveProductLinks,
  validateProductLinks,
} from "../src/utils/productLinks.js";

const id = (n) => n.toString(16).padStart(24, "0");
const SOFT = id(1);
const RO = id(2);
const AUTO = id(11);
const MANUAL_SUB = id(12);
const WALL = id(13);

const product = (n, extra = {}) => ({
  _id: id(100 + n),
  title: `P${n}`,
  stock: 5,
  ...extra,
});
const blog = (n, extra = {}) => ({
  _id: id(200 + n),
  title: `B${n}`,
  createdAt: new Date(2026, 0, n),
  ...extra,
});

test("related products: manual first in staff order, then subcategory, then category", () => {
  const self = product(0, {
    category: SOFT,
    subCategory: AUTO,
    relatedProducts: [id(105), id(104)],
    complementaryProducts: [id(106)],
  });
  const candidates = [
    self,
    product(1, { category: SOFT, subCategory: MANUAL_SUB }), // category only
    product(2, { category: SOFT, subCategory: AUTO, stock: 0 }), // sub, out
    product(3, { category: RO, subCategories: [AUTO] }), // sub via list
    product(4, { category: RO }), // manual
    product(5, { category: RO }), // manual
    product(6, { category: SOFT, subCategory: AUTO }), // complementary
    product(7, { category: RO, subCategory: WALL }), // unrelated
    product(3, { category: RO, subCategories: [AUTO] }), // duplicate
  ];
  assert.deepEqual(
    rankRelatedProducts(self, candidates).map((p) => p.title),
    ["P5", "P4", "P3", "P2", "P1"],
  );
  assert.deepEqual(
    rankRelatedProducts(self, candidates, 2).map((p) => p.title),
    ["P5", "P4"],
  );
});

test("related products: nothing relevant means an empty list, never filler", () => {
  const self = product(0, { category: SOFT });
  assert.deepEqual(
    rankRelatedProducts(self, [product(1, { category: RO })]),
    [],
  );
  assert.deepEqual(rankRelatedProducts(product(0), [product(1)]), []);
});

test("complementary products are staff-set only, in staff order", () => {
  const self = product(0, {
    category: SOFT,
    complementaryProducts: [id(102), id(100), id(109), id(101)],
  });
  const loaded = [product(1), product(2), product(0)];
  assert.deepEqual(
    pickComplementaryProducts(self, loaded).map((p) => p.title),
    ["P2", "P1"],
  );
  assert.deepEqual(pickComplementaryProducts(product(0), loaded), []);
});

test("product guides: direct link, then subcategory, then category, newest first; drafts never", () => {
  const self = product(0, {
    category: SOFT,
    subCategory: AUTO,
    blog: id(209),
  });
  const blogs = [
    blog(1, { category: SOFT }), // tier 2, older
    blog(2, { category: SOFT }), // tier 2, newer
    blog(3, { subCategories: [AUTO] }), // tier 3
    blog(4, { relatedProducts: [id(100)] }), // tier 4
    blog(5, { product: id(100), status: "draft" }), // draft
    blog(6, { category: RO }), // unrelated
    blog(9), // legacy product.blog link, tier 4
    blog(7, { product: { _id: id(100) }, status: "published" }), // populated
  ];
  assert.deepEqual(
    rankProductGuides(self, blogs).map((b) => b.title),
    ["B9", "B7", "B4", "B3", "B2", "B1"],
  );
});

test("collection guides: featured first, subcategory over parent category", () => {
  const sub = { _id: AUTO, featuredBlogs: [id(203)] };
  const blogs = [
    blog(1, { category: SOFT }), // parent category only: tier 1
    blog(2, { subCategory: AUTO }), // tier 3
    blog(3, { category: RO }), // featured, tier 5
    blog(4, { subCategory: AUTO, status: "draft" }),
    blog(5, { category: RO }), // unrelated
  ];
  assert.deepEqual(
    rankCollectionGuides(
      { type: "subcategory", collection: sub, parentId: SOFT },
      blogs,
    ).map((b) => b.title),
    ["B3", "B2", "B1"],
  );
  assert.deepEqual(
    rankCollectionGuides(
      { type: "category", collection: { _id: SOFT } },
      blogs,
    ).map((b) => b.title),
    ["B1"],
  );
});

test("collection products: featured first in staff order, then in stock", () => {
  const collection = { _id: SOFT, featuredProducts: [id(103), id(101)] };
  const products = [
    product(0, { stock: 0 }),
    product(1),
    product(2),
    product(3, { stock: 0 }),
    product(2),
  ];
  assert.deepEqual(
    orderCollectionProducts(collection, products).map((p) => p.title),
    ["P3", "P1", "P2", "P0"],
  );
});

test("accepts real ObjectIds", () => {
  const { ObjectId } = mongoose.Types;
  const self = product(0, {
    _id: new ObjectId(id(100)),
    subCategory: new ObjectId(AUTO),
  });
  const other = product(1, {
    _id: new ObjectId(id(101)),
    subCategories: [new ObjectId(AUTO)],
  });
  assert.deepEqual(
    rankRelatedProducts(self, [self, other]).map((p) => p.title),
    ["P1"],
  );
});

test("product links: parsed, self dropped, invalid and oversized lists refused", async () => {
  assert.deepEqual(resolveProductLinks({}), { set: {}, errors: {} });
  assert.deepEqual(
    resolveProductLinks(
      {
        relatedProducts: `${id(1)},${id(2)},${id(1)}`,
        complementaryProducts: null,
      },
      id(2),
    ),
    {
      set: { relatedProducts: [id(1)], complementaryProducts: [] },
      errors: {},
    },
  );
  assert.ok(
    resolveProductLinks({ relatedProducts: ["nope"] }).errors.relatedProducts,
  );
  assert.ok(
    resolveProductLinks({
      complementaryProducts: Array.from({ length: 25 }, (_, i) => id(i + 1)),
    }).errors.complementaryProducts,
  );
  assert.deepEqual(
    await validateProductLinks(
      { relatedProducts: [id(1), id(2)], complementaryProducts: [] },
      async (ids) => ids.length - 1,
    ),
    { relatedProducts: "1 linked product(s) not found" },
  );
});
