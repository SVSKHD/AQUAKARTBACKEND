import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import publicInvoiceRoutes from "../src/routes/publicInvoice.js";
import AquaInvoice from "../src/models/crm/invoice.js";
import publicInvoiceController from "../src/controllers/publicInvoice.js";
import { isSamePhone, maskPhone } from "../src/utils/customerPhone.js";

process.env.INVOICE_ACCESS_SECRET ||= "test-secret";

const idFor = (n) => `6a6ff135aafb698d0de99${String(n).padStart(3, "0")}`;
const queryFor = (value) => {
  const query = {
    select: () => query,
    maxTimeMS: () => query,
    lean: async () => value,
  };
  return query;
};

const startApp = async (t, customerDetails) => {
  t.mock.method(AquaInvoice, "findById", (id) =>
    queryFor({ _id: id, invoiceNo: "AQ-1", customerDetails, products: [] }),
  );
  t.mock.method(AquaInvoice, "updateOne", async () => ({}));
  const app = express();
  app.use(express.json());
  app.use("/public", publicInvoiceRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/public`;
};
const unlock = (base, id, phone) =>
  fetch(`${base}/${id}/unlock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone }),
  });
const open = (base, id, token) =>
  fetch(`${base}/${id}`, { headers: { Authorization: `Bearer ${token}` } });

test("phone hint shows two digits at each end", () => {
  assert.equal(maskPhone("9876543210"), "98••••••10");
  assert.equal(maskPhone("+6581234567"), "65••••••67");
  assert.equal(maskPhone(""), "");
});

test("phones match with or without the country code", () => {
  assert.ok(isSamePhone("+91 98765 43210", "9876543210"));
  assert.ok(isSamePhone("65 8123 4567", "+6581234567"));
  assert.ok(!isSamePhone("9876543211", "9876543210"));
  assert.ok(!isSamePhone("", ""));
  assert.ok(!isSamePhone({ $ne: "" }, "9876543210"));
});

test("the link alone doesn't open the invoice", async (t) => {
  const base = await startApp(t, { phone: 9876543210 });
  const response = await fetch(`${base}/${idFor(1)}`);
  assert.equal(response.status, 401);
  const text = await response.text();
  assert.match(text, /PHONE_REQUIRED/);
  assert.doesNotMatch(text, /AQ-1|9876543210/);
  const register = await fetch(`${base}/${idFor(1)}/warranty-email`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "a@b.co" }),
  });
  assert.equal(register.status, 401);
});

test("the full phone opens that invoice only", async (t) => {
  const base = await startApp(t, { phone: 9876543210 });
  const response = await unlock(base, idFor(2), "9876543210");
  assert.equal(response.status, 200);
  const { accessToken } = await response.json();
  assert.equal((await open(base, idFor(2), accessToken)).status, 200);
  assert.equal((await open(base, idFor(3), accessToken)).status, 401);
  assert.equal((await open(base, idFor(2), "forged")).status, 401);
});

test("wrong numbers are refused, then blocked for that invoice", async (t) => {
  const base = await startApp(t, { phone: 9876543210 });
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await unlock(base, idFor(4), "9800000010")).status, 403);
  }
  assert.equal((await unlock(base, idFor(4), "9876543210")).status, 429);
  assert.equal((await unlock(base, idFor(5), "9876543210")).status, 200);
});

test("an invoice without a phone can't be unlocked by phone", async (t) => {
  const base = await startApp(t, {});
  assert.equal((await unlock(base, idFor(6), "")).status, 403);
});

test("an unrelated Google account can't skip the phone lock", async (t) => {
  await startApp(t, { phone: 9876543210, email: "ravi@example.com" });
  const res = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await publicInvoiceController.loginDirectAccess(
    {
      params: { id: idFor(7) },
      firebaseUser: { uid: "u9", email: "someone@gmail.com" },
    },
    res,
  );
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "PHONE_REQUIRED");
});
