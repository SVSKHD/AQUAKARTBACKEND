import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDocumentViewLinks,
  buildInvoiceViewLinks,
  buildQuotationViewLinks,
  getInvoiceDocumentType,
} from "../src/utils/invoiceViews.js";

const ID = "6a6ff135aafb698d0de9966b";

test("builds separate admin and customer invoice destinations from one id", () => {
  assert.deepEqual(buildInvoiceViewLinks(ID), {
    documentId: ID,
    documentType: "invoice",
    invoiceId: ID,
    adminUrl: `https://admin.aquakart.co.in/admin/invoice/${ID}`,
    customerUrl: `https://aquakart.co.in/invoice/${ID}`,
  });
});

test("a PO invoice links customers to /po/ but staff to the invoice screen", () => {
  assert.equal(getInvoiceDocumentType({ po: true }), "po");
  assert.equal(getInvoiceDocumentType({ po: false }), "invoice");
  assert.equal(getInvoiceDocumentType(), "invoice");
  assert.deepEqual(buildInvoiceViewLinks(ID, { po: true }), {
    documentId: ID,
    documentType: "po",
    invoiceId: ID,
    adminUrl: `https://admin.aquakart.co.in/admin/invoice/${ID}`,
    customerUrl: `https://aquakart.co.in/po/${ID}`,
  });
});

test("quotations get their own admin and customer pages", () => {
  assert.deepEqual(buildQuotationViewLinks(ID), {
    documentId: ID,
    documentType: "quotation",
    adminUrl: `https://admin.aquakart.co.in/admin/quotation/${ID}`,
    customerUrl: `https://aquakart.co.in/quotation/${ID}`,
  });
});

test("ids are trimmed and URL-encoded; the type is case-insensitive", () => {
  const links = buildDocumentViewLinks(" Invoice ", " a/b c ");
  assert.equal(links.documentType, "invoice");
  assert.equal(links.documentId, "a/b c");
  assert.equal(links.customerUrl, "https://aquakart.co.in/invoice/a%2Fb%20c");
  assert.equal(
    links.adminUrl,
    "https://admin.aquakart.co.in/admin/invoice/a%2Fb%20c",
  );
});

test("unknown document types and missing ids are refused", () => {
  assert.throws(
    () => buildDocumentViewLinks("receipt", ID),
    /Unsupported document type/,
  );
  assert.throws(() => buildDocumentViewLinks("invoice", "  "), /required/);
  assert.throws(() => buildInvoiceViewLinks(null), /required/);
});
