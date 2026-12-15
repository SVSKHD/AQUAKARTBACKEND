import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import storefrontRoutes from "../src/routes/storefront.js";
import AquaProduct from "../src/models/product.js";
import AquaCategory from "../src/models/category.js";
import AquaSubCategory from "../src/models/sub-category.js";
import AquaBlog from "../src/models/blog.js";

// GET /v1/storefront/product/:slug and /collection/:type/:title must never
// return the dealer price, the reviews list or draft blogs, and must answer
// 404/400 cleanly. Models are mocked; no database. Query behaviour against a
// real MongoDB was checked separately (see docs/CHANGELOG.md, C3).

const CAT = "6528debce9e8a06a49a23b2c";
const SUB = "6acd88dbabf4d4bcba7e1cf3";
const P1 = "64b000000000000000000001";
const P2 = "64b000000000000000000002";
const B1 = "64b000000000000000000011";
const B2 = "64b000000000000000000012";

const chain = (result) => {
  const query = {
    select: () => query,
    populate: () => query,
    limit: () => query,
    sort: () => query,
    lean: () => query,
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return query;
};

const product = (id, extra = {}) => ({
  _id: id,
  title: `Softener ${id.slice(-1)}`,
  slug: `softener-${id.slice(-1)}`,
  price: 20000,
  dpPrice: 14000,
  stock: 2,
  category: { _id: CAT, title: "Water Softeners", slug: "water-softeners" },
  subCategory: { _id: SUB, title: "Automatic Softeners", category: CAT },
  reviews: [
    { name: "A", rating: 5, comment: "ok", user: "64b0000000000000000000ff" },
  ],
  user: "64b0000000000000000000aa",
  ratings: 4,
  numberOfReviews: 1,
  ...extra,
});

const blogs = [
  {
    _id: B1,
    title: "Guide",
    status: "published",
    product: P1,
    createdAt: new Date(),
  },
  {
    _id: B2,
    title: "Draft",
    status: "draft",
    product: P1,
    createdAt: new Date(),
  },
];

const startApp = async (t) => {
  const app = express();
  app.use("/v1/storefront", storefrontRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
};

const mock = (t, Model, name, impl) => t.mock.method(Model, name, impl);

test("product page: one call, no dealer price, reviews list or drafts", async (t) => {
  mock(t, AquaProduct, "findOne", (filter) =>
    chain(filter.slug === "softener-1" ? product(P1) : null),
  );
  mock(t, AquaProduct, "find", () => chain([product(P2)]));
  mock(t, AquaBlog, "find", () => chain(blogs));
  const base = await startApp(t);

  const response = await fetch(`${base}/v1/storefront/product/softener-1`);
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("cache-control"),
    "public, max-age=60, s-maxage=300",
  );
  const body = await response.json();
  const text = JSON.stringify(body);
  assert.ok(!text.includes("dpPrice"));
  assert.ok(!text.includes("Draft"));
  assert.ok(!("reviews" in body.data.product));
  assert.ok(!("user" in body.data.product));
  assert.deepEqual(body.data.reviews, { average: 4, count: 1 });
  assert.equal(body.data.product.category.slug, "water-softeners");
  assert.deepEqual(
    body.data.related.map((p) => p.title),
    ["Softener 2"],
  );
  assert.deepEqual(
    body.data.guides.map((g) => g.title),
    ["Guide"],
  );
  assert.ok(!("status" in body.data.guides[0]));
});

test("product page: unknown slug is a 404 that is not cached", async (t) => {
  mock(t, AquaProduct, "findOne", () => chain(null));
  const base = await startApp(t);
  const response = await fetch(`${base}/v1/storefront/product/nothing`);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("collection page: products and guides, no dealer price; bad type is 400", async (t) => {
  mock(t, AquaCategory, "findOne", (filter) =>
    chain(
      filter.title === "Water Softeners"
        ? { _id: CAT, title: "Water Softeners", intro: "Pick by family size" }
        : null,
    ),
  );
  mock(t, AquaProduct, "find", () => chain([product(P1), product(P2)]));
  mock(t, AquaSubCategory, "find", () =>
    chain([{ _id: SUB, title: "Automatic Softeners", category: CAT }]),
  );
  mock(t, AquaBlog, "find", () =>
    chain([
      { _id: B1, title: "Guide", status: "published", category: CAT },
      { _id: B2, title: "Draft", status: "draft", category: CAT },
    ]),
  );
  const base = await startApp(t);

  const response = await fetch(
    `${base}/v1/storefront/collection/category/Water%20Softeners`,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(!JSON.stringify(body).includes("dpPrice"));
  assert.equal(body.data.collection.intro, "Pick by family size");
  assert.equal(body.data.products.length, 2);
  assert.ok(body.data.products.every((p) => !("reviews" in p)));
  assert.deepEqual(
    body.data.guides.map((g) => g.title),
    ["Guide"],
  );
  assert.equal(body.data.subCategories.length, 1);

  const bad = await fetch(`${base}/v1/storefront/collection/brand/Kent`);
  assert.equal(bad.status, 400);
  const missing = await fetch(
    `${base}/v1/storefront/collection/category/Nothing`,
  );
  assert.equal(missing.status, 404);
});
