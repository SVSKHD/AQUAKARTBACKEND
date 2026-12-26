import assert from "node:assert/strict";
import test, { afterEach, beforeEach, mock } from "node:test";
import axios from "axios";
import AquaInvoice from "../src/models/crm/invoice.js";
import NotificationLog from "../src/models/crm/notificationLog.js";
import CustomerProfile from "../src/controllers/crm/customerProfile.js";
import { validateInvoicePayload } from "../src/controllers/crm/invoice.js";
import { deliverInvoiceWithSmsFallback } from "../src/services/invoiceSharing/invoiceDelivery.js";
import {
  buildTemplateComponents,
  clearTemplateCache,
} from "../src/services/notifications/fast2SmsInternational.js";
import {
  normalizeWhatsAppNumber,
  sendFast2SmsWhatsAppTemplate,
} from "../src/services/notifications/fast2SmsWhatsApp.js";
import {
  customerWhatsAppPhone,
  normalizeInternationalPhone,
  storableCustomerDetails,
} from "../src/utils/customerPhone.js";
import { normalizeIndianPhone } from "../src/utils/invoiceAccess.js";

const ENV = {
  FAST2SMS_API_KEY: "test-key",
  FAST2SMS_WHATSAPP_PHONE_NUMBER_ID: "555",
  FAST2SMS_WHATSAPP_INVOICE_MESSAGE_ID: "8340",
  FAST2SMS_BASE_URL: "http://fast2sms.invalid",
  FAST2SMS_SMS_ENABLED: "true",
  FAST2SMS_SMS_SENDER_ID: "AQUAKT",
  FAST2SMS_SMS_INVOICE_MESSAGE_ID: "77",
};
let saved;
beforeEach(() => {
  saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  clearTemplateCache();
});
afterEach(() => {
  mock.restoreAll();
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const TEMPLATE = {
  message_id: 8340,
  template_name: "invoice_ready",
  language: "en",
  components: [
    { type: "BODY", text: "Hi {{1}}, invoice {{2}} is ready: {{3}}" },
  ],
};
const listing = { data: { success: true, data: [{ templates: [TEMPLATE] }] } };
const accepted = {
  data: { messages: [{ id: "wamid.1" }], request_id: "req-1" },
};
const payload = (phone) => ({
  customerDetails: { name: "Asha", phone },
  products: [{ productName: "Softener", productQuantity: 1, productPrice: 1 }],
});

test("normalizes foreign numbers and never treats them as Indian", () => {
  assert.equal(
    normalizeInternationalPhone("+1 (415) 555-2671"),
    "+14155552671",
  );
  assert.equal(
    normalizeInternationalPhone("0044 7911 123456"),
    "+447911123456",
  );
  for (const value of ["+919876543210", "9876543210", "+1", "+1abc4155552671"])
    assert.equal(normalizeInternationalPhone(value), "");
  // Ten digits starting with 6, but it is Singapore.
  assert.equal(normalizeIndianPhone("+65 8123 4567"), "");
  assert.equal(normalizeWhatsAppNumber("+65 8123 4567"), null);
  assert.equal(normalizeIndianPhone("+91 98765 43210"), "9876543210");
});

test("validates Indian and foreign customer phones", () => {
  for (const phone of [9876543210, "+919876543210", "+14155552671"])
    assert.equal(validateInvoicePayload(payload(phone)).isValid, true);
  for (const phone of ["", "12345", "14155552671", "+1"])
    assert.ok(
      validateInvoicePayload(payload(phone)).errors["customerDetails.phone"],
    );
});

test("stores a number in one field only", () => {
  assert.deepEqual(
    storableCustomerDetails({
      name: "A",
      phone: "+1 415 555 2671",
      phoneCountry: "us",
    }),
    { name: "A", phoneInternational: "+14155552671", phoneCountry: "US" },
  );
  // Switching back to an Indian number drops the old foreign one.
  assert.deepEqual(
    storableCustomerDetails({
      phone: 9876543210,
      phoneInternational: "+14155552671",
      phoneCountry: "US",
    }),
    { phone: 9876543210 },
  );
});

test("the invoice keeps the foreign number and leaves phone empty", () => {
  const invoice = new AquaInvoice({
    customerDetails: storableCustomerDetails({
      phone: "+6581234567",
      phoneCountry: "SG",
    }),
  });
  assert.equal(invoice.customerDetails.phone, undefined);
  assert.equal(invoice.customerDetails.phoneInternational, "+6581234567");
  assert.equal(customerWhatsAppPhone(invoice.customerDetails), "+6581234567");
});

test("sends a foreign number through the Meta-format endpoint", async () => {
  const get = mock.method(axios, "get", async () => listing);
  const post = mock.method(axios, "post", async () => accepted);
  const send = () =>
    sendFast2SmsWhatsAppTemplate({
      to: "+14155552671",
      messageId: "8340",
      variables: ["Asha", "AQB1|2612", "https://x.test/i\n"],
    });
  await send();
  await send();
  assert.equal(get.mock.callCount(), 1, "template list is cached");
  const [url, body, options] = post.mock.calls[0].arguments;
  assert.equal(url, "http://fast2sms.invalid/dev/whatsapp/v26.0/555/messages");
  assert.equal(options.headers.Authorization, "test-key");
  assert.equal(body.to, "+14155552671");
  assert.deepEqual(body.template, {
    name: "invoice_ready",
    language: { code: "en" },
    components: [
      {
        type: "body",
        parameters: ["Asha", "AQB1|2612", "https://x.test/i"].map((text) => ({
          type: "text",
          text,
        })),
      },
    ],
  });
});

test("Indian numbers still use the simple endpoint", async () => {
  const get = mock.method(axios, "get", async () => ({
    data: { status: true, request_id: "r" },
  }));
  const post = mock.method(axios, "post", async () => accepted);
  await sendFast2SmsWhatsAppTemplate({
    to: "+91 98765 43210",
    messageId: "8340",
    variables: ["Asha"],
  });
  assert.equal(post.mock.callCount(), 0);
  assert.equal(
    get.mock.calls[0].arguments[0],
    "http://fast2sms.invalid/dev/whatsapp",
  );
  assert.equal(get.mock.calls[0].arguments[1].params.numbers, "9876543210");
});

test("a reply without a message ID is a failure", async () => {
  mock.method(axios, "get", async () => listing);
  mock.method(axios, "post", async () => ({
    data: { status: false, message: "Invalid Numbers" },
  }));
  await assert.rejects(
    sendFast2SmsWhatsAppTemplate({
      to: "+14155552671",
      messageId: "8340",
      variables: ["a", "b", "c"],
    }),
    (error) =>
      error.code === "FAST2SMS_REJECTED" &&
      /Invalid Numbers/.test(error.message),
  );
});

test("fills header, body and button variables in order", () => {
  const template = {
    components: [
      { type: "HEADER", format: "DOCUMENT" },
      { type: "BODY", text: "{{1}} {{2}} {{1}}" },
      {
        type: "BUTTONS",
        buttons: [
          { type: "PHONE_NUMBER" },
          { type: "URL", url: "https://x.test/{{1}}" },
        ],
      },
    ],
  };
  const components = buildTemplateComponents({
    template,
    variables: ["a", "b", "c"],
    mediaUrl: "https://x.test/i.pdf",
    documentFilename: "i.pdf",
  });
  assert.deepEqual(components, [
    {
      type: "header",
      parameters: [
        {
          type: "document",
          document: { link: "https://x.test/i.pdf", filename: "i.pdf" },
        },
      ],
    },
    {
      type: "body",
      parameters: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ],
    },
    {
      type: "button",
      sub_type: "url",
      index: "1",
      parameters: [{ type: "text", text: "c" }],
    },
  ]);
  assert.throws(
    () => buildTemplateComponents({ template, variables: ["a"] }),
    (error) => error.code === "WHATSAPP_TEMPLATE_MEDIA_REQUIRED",
  );
});

test("invoice delivery logs the foreign number and never falls back to SMS", async () => {
  const logs = [];
  mock.method(NotificationLog, "create", async (data) => {
    const log = { ...data, save: async () => {} };
    logs.push(log);
    return log;
  });
  const get = mock.method(axios, "get", async () => listing);
  const post = mock.method(axios, "post", async () => accepted);
  const invoice = {
    _id: "64b000000000000000000001",
    invoiceNo: "AQ-1",
    customerDetails: { name: "Asha", phoneInternational: "+447911123456" },
  };
  const result = await deliverInvoiceWithSmsFallback({ invoice });
  assert.equal(result.channel, "whatsapp");
  assert.equal(logs[0].phone, "+447911123456");
  assert.equal(logs[0].status, "sent");
  assert.equal(logs[0].providerMessageId, "req-1");

  post.mock.mockImplementation(async () => {
    throw Object.assign(new Error("400"), {
      response: { status: 400, data: { message: "Not enabled" } },
    });
  });
  await assert.rejects(
    deliverInvoiceWithSmsFallback({ invoice }),
    /outside India failed: Not enabled/,
  );
  assert.equal(logs.length, 2, "no SMS attempt");
  assert.equal(get.mock.callCount(), 1);
});

test("editing an offline customer keeps the number in one field", async () => {
  const update = mock.method(AquaInvoice, "updateMany", async () => ({
    matchedCount: 1,
    modifiedCount: 1,
  }));
  const edit = async (key, phone) => {
    let status;
    const res = {
      status(code) {
        status = code;
        return this;
      },
      json: () => {},
    };
    await CustomerProfile.updateOfflineProfile(
      { params: { key: encodeURIComponent(key) }, body: { phone } },
      res,
    );
    assert.equal(status, 200);
    return update.mock.calls.at(-1).arguments;
  };
  // The ten-digit Singapore number must never match an Indian customer.
  assert.deepEqual(await edit("+6581234567", "9876543210"), [
    { "customerDetails.phoneInternational": "+6581234567" },
    {
      $set: { "customerDetails.phone": 9876543210 },
      $unset: {
        "customerDetails.phoneInternational": "",
        "customerDetails.phoneCountry": "",
      },
    },
  ]);
  const [, change] = await edit("9876543210", "+14155552671");
  assert.deepEqual(change, {
    $set: { "customerDetails.phoneInternational": "+14155552671" },
    $unset: { "customerDetails.phone": "" },
  });
});
