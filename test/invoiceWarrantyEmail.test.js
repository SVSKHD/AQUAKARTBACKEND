import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import publicInvoiceRoutes from "../src/routes/publicInvoice.js";
import AquaInvoice from "../src/models/crm/invoice.js";
import publicInvoiceController from "../src/controllers/publicInvoice.js";
import { signInvoiceAccessToken } from "../src/utils/invoiceAccess.js";

process.env.INVOICE_ACCESS_SECRET ||= "test-secret";

const ID = "6a6ff135aafb698d0de9966b";
const INVOICE = {
  _id: ID,
  invoiceNo: "AQ-1",
  firebaseUid: "uid-1",
  customerEmailNormalized: "ravi@example.com",
  customerDetails: { name: "Ravi", email: "ravi@example.com" },
  transitDelivery: { destination: { lat: 17.4, lng: 78.3 } },
  products: [],
};

const tokenFor = (id) =>
  signInvoiceAccessToken({ invoiceIds: [id], email: "", grant: "phone" });

const queryFor = (value) => {
  const query = {
    select: () => query,
    maxTimeMS: () => query,
    lean: async () => value,
  };
  return query;
};

const startApp = async (t) => {
  const app = express();
  app.use(express.json());
  app.use("/public", publicInvoiceRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/public`;
};

const register = (base, body, id = ID) =>
  fetch(`${base}/${id}/warranty-email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-invoice-access": tokenFor(id),
    },
    body: JSON.stringify(body),
  });

test("GET /:id opens with invoice access and hides internal fields", async (t) => {
  t.mock.method(AquaInvoice, "findById", () =>
    queryFor({
      ...INVOICE,
      warrantyRegistration: { email: "private@example.com" },
    }),
  );
  t.mock.method(AquaInvoice, "updateOne", async () => ({}));
  const response = await fetch(`${await startApp(t)}/${ID}`, {
    headers: { Authorization: `Bearer ${tokenFor(ID)}` },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.invoiceNo, "AQ-1");
  assert.equal(body.warrantyEmailRegistered, true);
  for (const field of [
    "firebaseUid",
    "customerEmailNormalized",
    "transitDelivery",
    "warrantyRegistration",
  ])
    assert.equal(field in body, false, field);
});

test("GET /:id: 404 for bad or unknown ids", async (t) => {
  t.mock.method(AquaInvoice, "findById", () => queryFor(null));
  const base = await startApp(t);
  assert.equal((await fetch(`${base}/bad-id`)).status, 404);
  assert.equal((await fetch(`${base}/${ID}`)).status, 404);
});

test("warranty email is saved without touching ownership", async (t) => {
  const update = t.mock.method(AquaInvoice, "findOneAndUpdate", () =>
    queryFor(INVOICE),
  );
  const response = await register(await startApp(t), {
    email: " New@Example.com ",
  });
  assert.equal(response.status, 200);
  const [, change] = update.mock.calls[0].arguments;
  assert.deepEqual(Object.keys(change.$set), ["warrantyRegistration"]);
  assert.equal(change.$set.warrantyRegistration.email, "new@example.com");
  assert.equal(change.$set.warrantyRegistration.verified, false);
});

test("Google warranty email: needs a Google token", async (t) => {
  const update = t.mock.method(AquaInvoice, "findOneAndUpdate", () =>
    queryFor(INVOICE),
  );
  const response = await fetch(
    `${await startApp(t)}/${ID}/warranty-email/google`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "typed@example.com" }),
    },
  );
  assert.equal(response.status, 401);
  assert.equal(update.mock.callCount(), 0);
});

test("Google warranty email: uses the token's email, not the body", async (t) => {
  const update = t.mock.method(AquaInvoice, "findOneAndUpdate", () =>
    queryFor(INVOICE),
  );
  const res = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json: () => res,
  };
  await publicInvoiceController.registerWarrantyEmail(
    {
      params: { id: ID },
      get: (name) => (name === "x-invoice-access" ? tokenFor(ID) : undefined),
      body: { email: "typed@example.com" },
      firebaseUser: { uid: "u1", email: "picked@gmail.com" },
    },
    res,
  );
  assert.equal(res.statusCode, 200);
  const saved = update.mock.calls[0].arguments[1].$set.warrantyRegistration;
  assert.equal(saved.email, "picked@gmail.com");
  assert.equal(saved.verified, true);
});

test("warranty email: invalid input never reaches the database", async (t) => {
  const update = t.mock.method(AquaInvoice, "findOneAndUpdate", () =>
    queryFor(null),
  );
  const base = await startApp(t);
  assert.equal((await register(base, { email: "nope" })).status, 400);
  assert.equal((await register(base, { email: { $ne: "" } })).status, 400);
  assert.equal((await register(base, { email: "a@b.co" }, "bad")).status, 404);
  assert.equal(update.mock.callCount(), 0);
});

test("warranty email: first one wins, repeats are fine", async (t) => {
  t.mock.method(AquaInvoice, "findOneAndUpdate", () => queryFor(null));
  t.mock.method(AquaInvoice, "findById", () =>
    queryFor({ warrantyRegistration: { email: "first@example.com" } }),
  );
  const base = await startApp(t);
  assert.equal(
    (await register(base, { email: "first@example.com" })).status,
    200,
  );
  assert.equal(
    (await register(base, { email: "other@example.com" })).status,
    409,
  );
});

test("warranty email: quotations are refused", async (t) => {
  t.mock.method(AquaInvoice, "findOneAndUpdate", () => queryFor(null));
  t.mock.method(AquaInvoice, "findById", () => queryFor({ quotation: true }));
  assert.equal(
    (await register(await startApp(t), { email: "a@b.co" })).status,
    404,
  );
});
