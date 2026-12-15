import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
  CATALOG_M2M_INDEXES,
  chunk,
  planCatalogM2m,
} from "../src/scripts/lib/catalogM2mPlan.js";

const id = (n) => n.toString(16).padStart(24, "0");
const SOFT = id(1); // category: Softeners
const RO = id(2); // category: RO
const AUTO = id(11); // subcategory Automatic, under Softeners
const WALL = id(12); // subcategory Wall-Mount RO, under RO
const P1 = id(21);
const P2 = id(22);

const base = () => ({
  categories: [
    { _id: SOFT, title: "Softeners" },
    { _id: RO, title: "RO" },
  ],
  subCategories: [
    { _id: AUTO, title: "Automatic Softeners", category: SOFT },
    { _id: WALL, title: "Wall-Mount RO", category: RO },
  ],
  products: [],
  blogs: [],
});

test("backfills the lists from the single fields, primary first", () => {
  const input = base();
  input.products = [
    { _id: P1, title: "Softener 8L", category: SOFT, subCategory: AUTO },
  ];
  const { report, writes } = planCatalogM2m(input);
  assert.deepEqual(writes.products, [
    {
      id: P1,
      before: { categories: undefined, subCategories: undefined },
      set: { categories: [SOFT], subCategories: [AUTO] },
    },
  ]);
  assert.equal(report.changes.products, 1);
  assert.deepEqual(report.orphans, []);
  assert.deepEqual(report.parentDrift, []);
});

test("keeps existing entries after the primary and skips documents already done", () => {
  const input = base();
  input.products = [
    // Already migrated: nothing to write.
    {
      _id: P1,
      title: "Done",
      category: SOFT,
      subCategory: AUTO,
      categories: [SOFT],
      subCategories: [AUTO],
    },
    // A second category added through the CRM after C1, primary missing.
    {
      _id: P2,
      title: "Both",
      category: SOFT,
      subCategory: AUTO,
      categories: [RO],
      subCategories: [WALL],
    },
  ];
  const { report, writes } = planCatalogM2m(input);
  assert.equal(report.changes.unchanged, 1);
  assert.deepEqual(writes.products, [
    {
      id: P2,
      before: { categories: [RO], subCategories: [WALL] },
      set: { categories: [SOFT, RO], subCategories: [AUTO, WALL] },
    },
  ]);
});

test("reports parent drift and missing references without copying them", () => {
  const input = base();
  const GONE = id(99);
  input.products = [
    // Softener filed under an RO subcategory while its category is Softeners.
    { _id: P1, title: "Softener 25L", category: SOFT, subCategory: WALL },
    { _id: P2, title: "Lost", category: GONE, subCategory: GONE },
  ];
  const { report, writes } = planCatalogM2m(input);

  assert.equal(report.parentDrift.length, 1);
  assert.equal(report.parentDrift[0].id, P1);
  assert.equal(report.parentDrift[0].subCategoryTitle, "Wall-Mount RO");
  assert.equal(report.parentDrift[0].subCategoryParentTitle, "RO");
  assert.equal(report.parentDrift[0].categoryTitle, "Softeners");
  assert.deepEqual(writes.products[0].set, { categories: [SOFT] });

  assert.deepEqual(
    report.orphans.map((o) => [o.id, o.field]),
    [
      [P2, "category"],
      [P2, "subCategory"],
    ],
  );
  // Nothing valid to write for the orphan, and no empty lists are created.
  assert.equal(writes.products.length, 1);
});

test("blogs get relatedProducts from product, and missing products are reported", () => {
  const input = base();
  const GONE = id(98);
  input.products = [{ _id: P1, title: "Softener", category: SOFT }];
  input.blogs = [
    {
      _id: id(31),
      title: "Guide",
      status: "published",
      category: SOFT,
      subCategory: AUTO,
      product: P1,
    },
    { _id: id(32), title: "Old", product: GONE },
  ];
  const { report, writes } = planCatalogM2m(input);
  assert.deepEqual(writes.blogs, [
    {
      id: id(31),
      before: {
        categories: undefined,
        subCategories: undefined,
        relatedProducts: undefined,
      },
      set: {
        categories: [SOFT],
        subCategories: [AUTO],
        relatedProducts: [P1],
      },
    },
  ]);
  assert.deepEqual(
    report.orphans.map((o) => [o.kind, o.field]),
    [["blog", "product"]],
  );
  assert.deepEqual(
    report.blogsWithoutCategory.map((b) => b.title),
    ["Old"],
  );
});

test("reports duplicate titles, missing parents and products without a subcategory", () => {
  const input = base();
  input.subCategories.push({
    _id: id(13),
    title: "  automatic   softeners ",
    category: id(97),
  });
  input.products = [
    { _id: P1, title: "Softener 100L", category: SOFT },
    { _id: P2, title: "softener 100l" },
  ];
  const { report } = planCatalogM2m(input);
  assert.equal(report.duplicateTitles.subCategories.length, 1);
  assert.equal(report.duplicateTitles.products.length, 1);
  assert.deepEqual(
    report.subCategoriesWithMissingParent.map((s) => s.id),
    [id(13)],
  );
  assert.deepEqual(
    report.productsWithoutSubCategory.map((p) => p.id),
    [P1, P2],
  );
  assert.deepEqual(
    report.productsWithoutCategory.map((p) => p.id),
    [P2],
  );
});

test("accepts populated references and ObjectId-like values", () => {
  const input = base();
  input.products = [
    {
      _id: { _id: P1 },
      title: "Populated",
      category: { _id: SOFT, title: "Softeners" },
      subCategory: { _id: AUTO },
    },
  ];
  const { writes } = planCatalogM2m(input);
  assert.deepEqual(writes.products[0].set, {
    categories: [SOFT],
    subCategories: [AUTO],
  });
});

test("accepts real ObjectIds as the driver returns them", () => {
  const { ObjectId } = mongoose.Types;
  const input = base();
  input.categories[0]._id = new ObjectId(SOFT);
  input.subCategories[0] = {
    _id: new ObjectId(AUTO),
    title: "Automatic Softeners",
    category: new ObjectId(SOFT),
  };
  input.products = [
    {
      _id: new ObjectId(P1),
      title: "Driver doc",
      category: new ObjectId(SOFT),
      subCategory: new ObjectId(AUTO),
      categories: [new ObjectId(SOFT)],
    },
  ];
  const { writes } = planCatalogM2m(input);
  assert.deepEqual(writes.products, [
    {
      id: P1,
      before: { subCategories: undefined },
      set: { subCategories: [AUTO] },
    },
  ]);
});

test("index list and batching", () => {
  assert.ok(
    CATALOG_M2M_INDEXES.blogs.some(
      (index) => JSON.stringify(index.key) === '{"categories":1,"status":1}',
    ),
  );
  assert.ok(
    [...CATALOG_M2M_INDEXES.products, ...CATALOG_M2M_INDEXES.blogs].every(
      (index) => index.name.startsWith("m2m_"),
    ),
  );
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});
