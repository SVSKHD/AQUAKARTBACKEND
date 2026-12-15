import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import productRoutes from "../src/routes/product.js";
import categoryRoutes from "../src/routes/category.js";
import subCategoryRoutes from "../src/routes/sub-category.js";
import blogRoutes from "../src/routes/blog.js";
import AquaProduct from "../src/models/product.js";
import AquaCategory from "../src/models/category.js";
import AquaSubCategory from "../src/models/sub-category.js";
import AquaBlog from "../src/models/blog.js";
import AquaAdminUser from "../src/models/crm/adminUser.js";
import { publicProduct } from "../src/utils/publicProduct.js";

// The dealer price (dpPrice) and reviewer emails must never reach anonymous
// callers of the public catalogue routes. Models are mocked; no database.

const ADMIN_ID = "64b0000000000000000000aa";
const CAT_ID = "6528debce9e8a06a49a23b2c";
const SUB_ID = "6acd88dbabf4d4bcba7e1cf3";
const PRODUCT_ID = "64b000000000000000000001";
const OTHER_ID = "64b000000000000000000002";
const BLOG_ID = "64b000000000000000000003";

const product = (id = PRODUCT_ID) =>
  new AquaProduct({
    _id: id,
    title: `Purifier ${id.slice(-1)}`,
    price: 12000,
    dpPrice: 9000,
    category: CAT_ID,
  });

// A Mongoose query stand-in: chainable, awaitable, records select() calls.
const chain = (result, calls = {}) => {
  const query = {
    select(arg) {
      calls.select = arg;
      return query;
    },
    populate(...args) {
      (calls.populate ||= []).push(args);
      return query;
    },
    limit: () => query,
    sort: () => query,
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return query;
};

const startApp = async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-privacy";
  const app = express();
  app.use("/v1", productRoutes);
  app.use("/v1", categoryRoutes);
  app.use("/v1", subCategoryRoutes);
  app.use("/v1", blogRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  t.mock.method(AquaAdminUser, "findById", () => ({
    populate: async () => ({ _id: ADMIN_ID, role: 1, status: "active" }),
  }));
  const adminToken = jwt.sign({ _id: ADMIN_ID }, process.env.JWT_SECRET);
  const get = async (path, token) => {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/v1/${path}`,
      { headers: token ? { authorization: `Bearer ${token}` } : {} },
    );
    return { status: response.status, text: await response.text() };
  };
  return { get, adminToken };
};

const assertNoDealerPrice = (text) => {
  assert.ok(!text.includes("dpPrice"), "dpPrice leaked");
  assert.ok(!text.includes("9000"), "dealer price value leaked");
};

test("publicProduct removes dpPrice from documents and plain objects", () => {
  assert.equal(publicProduct(product()).dpPrice, undefined);
  assert.equal(publicProduct(product()).price, 12000);
  assert.deepEqual(publicProduct({ title: "x", dpPrice: 1 }), { title: "x" });
  assert.equal(publicProduct(null), null);
});

test("all-products: dpPrice only for an admin token, never for query=ecom", async (t) => {
  const { get, adminToken } = await startApp(t);
  const calls = {};
  t.mock.method(AquaProduct, "find", () => chain([product()], calls));

  const anonymous = await get("all-products?query=crm");
  assert.equal(anonymous.status, 200);
  assert.equal(calls.select, "-dpPrice");
  assertNoDealerPrice(anonymous.text);

  const forged = await get("all-products?query=crm", "not-a-real-token");
  assert.equal(forged.status, 200);
  assertNoDealerPrice(forged.text);

  const admin = await get("all-products?query=crm", adminToken);
  assert.equal(admin.status, 200);
  assert.equal(calls.select, "");
  assert.equal(JSON.parse(admin.text).data[0].dpPrice, 9000);

  const ecom = await get("all-products?query=ecom", adminToken);
  assert.equal(calls.select, "-dpPrice");
  assertNoDealerPrice(ecom.text);
});

test("all-products: a non-admin staff token does not get dpPrice", async (t) => {
  const { get, adminToken } = await startApp(t);
  AquaAdminUser.findById.mock.mockImplementation(() => ({
    populate: async () => ({ _id: ADMIN_ID, role: 2, status: "active" }),
  }));
  t.mock.method(AquaProduct, "find", () => chain([product()]));
  assertNoDealerPrice((await get("all-products?query=crm", adminToken)).text);
});

test("single product routes and limited list strip dpPrice from product and related", async (t) => {
  const { get } = await startApp(t);
  t.mock.method(AquaProduct, "findById", () => chain(product()));
  t.mock.method(AquaProduct, "findOne", () => chain(product()));
  t.mock.method(AquaProduct, "find", () =>
    chain([product(), product(OTHER_ID)]),
  );

  for (const path of [
    `product/${PRODUCT_ID}`,
    "product-title/Purifier%201",
    "product?searchField=title&value=Purifier%201",
    "products/5",
  ]) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assertNoDealerPrice(response.text);
    assert.ok(response.text.includes("12000"), `${path} keeps the price`);
  }
});

test("category, subcategory and blog related products strip dpPrice", async (t) => {
  const { get } = await startApp(t);
  const category = { _id: CAT_ID, title: "Water Purifiers" };
  t.mock.method(AquaCategory, "findById", async () => category);
  t.mock.method(AquaCategory, "findOne", async () => category);
  t.mock.method(AquaSubCategory, "findOne", () =>
    chain({ _id: SUB_ID, title: "RO", category }),
  );
  t.mock.method(AquaBlog, "findOne", async () => ({
    _id: BLOG_ID,
    title: "Guide",
    category: CAT_ID,
  }));
  t.mock.method(AquaProduct, "find", () => chain([product()]));

  for (const path of [
    `category/${CAT_ID}`,
    "category-title/Water%20Purifiers",
    "subcategory-title/RO",
    `blog/${BLOG_ID}`,
  ]) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assertNoDealerPrice(response.text);
    assert.ok(response.text.includes("12000"), `${path} keeps products`);
  }
});

test("public reviews never include reviewer emails", async (t) => {
  const { get } = await startApp(t);
  const calls = {};
  // What populate would return if it still loaded the email.
  const reviewed = {
    _id: PRODUCT_ID,
    title: "Purifier 1",
    ratings: 5,
    numberOfReviews: 1,
    reviews: [
      {
        _id: OTHER_ID,
        user: {
          _id: OTHER_ID,
          firstName: "",
          lastName: "",
          email: "buyer@example.com",
        },
        name: "Anonymous",
        rating: 5,
        comment: "Good",
        createdAt: new Date("2026-12-01"),
      },
    ],
  };
  t.mock.method(AquaProduct, "findById", () => chain(reviewed, calls));

  const response = await get(`product/review/${PRODUCT_ID}`);
  assert.equal(response.status, 200);
  assert.ok(!response.text.includes("buyer@example.com"));
  assert.ok(!response.text.includes('"email"'));
  assert.equal(JSON.parse(response.text).data.reviews[0].name, "Anonymous");
  assert.deepEqual(calls.populate, [["reviews.user", "firstName lastName"]]);
});
