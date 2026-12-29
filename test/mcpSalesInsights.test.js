import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  buildInvoiceIntelligence,
  classifyProduct,
} from "../src/services/invoiceIntelligence.js";
import {
  buildEnquiryIntelligence,
  findOpportunities,
} from "../src/services/enquiryIntelligence.js";
import { createInsightTools } from "../src/services/mcp/insightTools.js";
import { createAquakartMcpServer } from "../src/services/mcp/server.js";
import { MCP_SCOPES, MCP_SCOPE_LIST } from "../src/services/mcp/config.js";
import { permittedScopes } from "../src/services/mcp/oauthProvider.js";
import { ctxFor } from "./support/mcpFakes.js";

const SOFTENER = "Kent Automatic Water Softener 25L";
let serial = 0;
const invoice = (over = {}) => {
  serial += 1;
  const phone = String(9000000000 + serial);
  return {
    _id: `i${serial}`,
    date: "2026-03-10",
    paidStatus: "paid",
    customerDetails: {
      name: `Person ${serial}`,
      phone,
      address: `Flat ${serial}, Tellapur, Hyderabad`,
      ...over.customerDetails,
    },
    products: [{ productName: SOFTENER, productQuantity: 1 }],
    ...Object.fromEntries(
      Object.entries(over).filter(([key]) => key !== "customerDetails"),
    ),
  };
};
const lead = (over = {}) => {
  serial += 1;
  return {
    _id: `l${serial}`,
    created_at: "2026-03-11T06:00:00Z",
    contact_name: `Lead ${serial}`,
    phone: String(8000000000 + serial),
    qualification: {
      locality: "Tellapur",
      water_source: "borewell",
      hardness_level: "hard",
      hardness_ppm: 500 + serial,
      water_problem: "white marks on tap",
    },
    ...over,
  };
};

test("invoices: quotations, purchase orders, unpaid and duplicates are excluded", () => {
  const first = invoice();
  const out = buildInvoiceIntelligence([
    first,
    { ...first, _id: "copy" },
    invoice({ quotation: true }),
    invoice({ po: true }),
    invoice({ paidStatus: "unpaid" }),
    invoice({ customerDetails: { name: "Test dummy" } }),
  ]);
  assert.equal(out.invoicesUsed, 1);
  assert.equal(out.customers, 1);
  assert.equal(
    Object.values(out.excludedInvoices).reduce((a, b) => a + b, 0),
    5,
  );
});

test("invoices: plumbing, installation and spares are never counted as products", () => {
  for (const name of [
    "Plumbing material",
    "Installation charges",
    "CPVC pipe 1 inch",
    "Service charge",
  ])
    assert.equal(classifyProduct(name)?.model, undefined, name);
  const out = buildInvoiceIntelligence([
    invoice({
      products: [
        { productName: SOFTENER, productQuantity: 2 },
        { productName: "Installation charges", productQuantity: 1 },
      ],
    }),
  ]);
  assert.equal(out.categories.length, 1);
  assert.equal(out.categories[0].units, 2);
  assert.equal(out.excludedLines, 1);
});

test("privacy: a place under the floor is counted, never named, and the floor cannot be lowered", () => {
  const two = [invoice(), invoice()];
  const low = buildInvoiceIntelligence(two, { minCustomers: 1 });
  assert.deepEqual(low.localities, []);
  const three = buildInvoiceIntelligence([...two, invoice()]);
  assert.equal(three.localities[0].customers, 3);

  const few = buildEnquiryIntelligence([lead(), lead()], { minCustomers: 1 });
  assert.deepEqual(few.localities, []);
  assert.equal(few.localitiesBelowFloor, 1);
});

test("enquiries: one person counts once; test and duplicate leads are ignored", () => {
  const one = lead();
  const out = buildEnquiryIntelligence([
    one,
    { ...one, _id: "again" },
    lead(),
    lead(),
    lead({ contact_name: "Test user" }),
    lead({ lost_reason: { category: "duplicate" } }),
  ]);
  assert.equal(out.people, 3);
  assert.equal(out.ignored, 2);
  assert.deepEqual(out.waterSources, [{ source: "borewell", people: 3 }]);
  const [place] = out.localities;
  assert.equal(place.people, 3);
  assert.equal(place.hardnessReadings, 3);
  assert.ok(place.medianHardnessPpm > 500);
  assert.ok(place.topics.some((t) => t.topic === "tap or shower"));
});

test("enquiries: unknown values and readings under the floor are left out", () => {
  const q = { locality: "Tellapur", water_source: "unknown" };
  const out = buildEnquiryIntelligence([
    lead({ qualification: q }),
    lead({ qualification: q }),
    lead(),
  ]);
  assert.deepEqual(out.waterSources, [{ source: "borewell", people: 1 }]);
  assert.equal(out.localities[0].hardnessReadings, null);
  assert.equal(out.localities[0].medianHardnessPpm, null);
  assert.deepEqual(out.localities[0].topics, []);
});

test("opportunities: more enquiries than customers; unknown sales stay unknown", () => {
  const enquiries = {
    localities: [
      { name: "A", people: 9, topics: [] },
      { name: "B", people: 4, topics: [] },
      { name: "C", people: 3, topics: [] },
    ],
  };
  const sales = {
    localities: [
      { name: "A", customers: 3 },
      { name: "B", customers: 8 },
    ],
  };
  assert.deepEqual(
    findOpportunities(sales, enquiries).map((r) => [r.name, r.customers]),
    [
      ["A", 3],
      ["C", null],
    ],
  );
});

const call = async (scopes, args = {}, store) => {
  const server = createAquakartMcpServer({
    blogTools: {},
    instagramTools: {},
    insightTools: createInsightTools({ store }),
    auth: ctxFor(scopes).auth,
    correlationId: "test-correlation-id",
    resourceMetadataUrl: "http://localhost/.well-known/x",
    log: { log() {}, error() {} },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(a);
  const result = await client.callTool({
    name: "aquakart_sales_insights",
    arguments: args,
  });
  await client.close();
  let body = result.structuredContent;
  if (!body)
    try {
      body = JSON.parse(result.content[0].text);
    } catch (_error) {
      body = { text: result.content[0].text };
    }
  return { result, body };
};

test("MCP: totals only, no customer detail in the whole answer", async () => {
  const invoices = [invoice(), invoice(), invoice()];
  const leads = [lead(), lead(), lead()];
  const store = { invoices: async () => invoices, leads: async () => leads };
  const { body, result } = await call([MCP_SCOPES.insightsRead], {}, store);
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.equal(body.sales.customers, 3);
  assert.equal(body.enquiries.people, 3);
  assert.equal(body.truncated, false);
  const text = JSON.stringify(result);
  for (const row of invoices)
    for (const secret of [
      row.customerDetails.name,
      row.customerDetails.phone,
      row.customerDetails.address,
    ])
      assert.ok(!text.includes(secret), secret);
  for (const row of leads) {
    assert.ok(!text.includes(row.phone));
    assert.ok(!text.includes(row.contact_name));
  }
});

test("MCP: needs insights:read, checks dates and the floor", async () => {
  let reads = 0;
  const store = {
    invoices: async () => ((reads += 1), []),
    leads: async () => [],
  };
  const others = MCP_SCOPE_LIST.filter((s) => s !== MCP_SCOPES.insightsRead);
  const denied = await call(others, {}, store);
  assert.equal(denied.body.error.code, "INSUFFICIENT_SCOPE");
  const mine = [MCP_SCOPES.insightsRead];
  for (const args of [
    { from: "2026-02-31" },
    { from: "2026-03-02", to: "2026-03-01" },
  ])
    assert.equal(
      (await call(mine, args, store)).body.error.code,
      "VALIDATION_FAILED",
    );
  assert.equal(
    (await call(mine, { minCustomers: 1 }, store)).result.isError,
    true,
  );
  assert.equal(reads, 0);
});

test("permissions: insights:read needs analytics.read", () => {
  const staff = (permissions) => ({
    role: 0,
    roleRef: { slug: "staff", isActive: true, permissions },
  });
  const all = [MCP_SCOPES.insightsRead];
  assert.deepEqual(permittedScopes(staff(["invoices.audit"]), all), []);
  assert.deepEqual(permittedScopes(staff(["analytics.read"]), all), all);
});

test("dates: an enquiry belongs to its day in India", async () => {
  const tools = createInsightTools({
    store: {
      invoices: async () => [],
      leads: async () => [
        // 00:30 and 23:30 on 1 March in India, then 00:30 on 2 March.
        lead({ created_at: "2026-02-28T19:00:00Z" }),
        lead({ created_at: "2026-03-01T18:00:00Z" }),
        lead({ created_at: "2026-03-01T19:00:00Z" }),
      ],
    },
  });
  const { enquiries } = await tools.salesInsights({
    from: "2026-03-01",
    to: "2026-03-01",
  });
  assert.equal(enquiries.people, 2);
});
