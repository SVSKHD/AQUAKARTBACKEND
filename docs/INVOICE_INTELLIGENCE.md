# Sales and enquiry statistics (`aquakart_sales_insights`)

Last reviewed: 2026-12-29 (Asia/Calcutta). Verify details in source:
`src/services/invoiceIntelligence.js` (invoice rules, product and locality
names), `src/services/enquiryIntelligence.js` (leads, opportunities),
`src/services/mcp/insightTools.js` (MongoDB reads, MCP tool and schemas).
Tests: `test/mcpSalesInsights.test.js`. OAuth and the other tools are in
[MCP_BLOG_PUBLISHING.md](MCP_BLOG_PUBLISHING.md).

One read-only MCP tool for content planning. Every number is counted by
code from stored invoices and leads; nothing is estimated and no AI is used.
It writes nothing.

- **Scope:** `insights:read`, which needs the CRM permission
  `analytics.read`. It starts unticked on the consent page. Existing
  connections must reconnect to get it.
- **Input:** `from`, `to` (`YYYY-MM-DD`, both optional) and `minCustomers`
  (3 or more; it cannot be lowered).

## Privacy

- The answer holds totals only: no names, phones, emails, addresses, invoice
  numbers or free text.
- A locality with fewer than 3 customers (or 3 people, for enquiries) is
  counted in `localitiesBelowFloor` or `localityCoverage`, never named.
  Per-model numbers and hardness medians in a locality obey the same floor.

## What is counted

- Left out: quotations, purchase orders, invoices not paid or part-paid,
  invoices without a customer or a product, test records, and duplicates
  (same customer and same models within one day).
- Left-out lines: plumbing material, pipes, fittings, valves, installation,
  service, spares and accessories.
- A customer is one phone number, so one person with two numbers is two
  customers.
- Locality is read from the free-text address by a list of known place and
  building names. An address that matches nothing is counted as not placed.
- Leads: water source, hardness, locality, and topics found by keywords in
  the problem and the messages. Leads marked duplicate and test names are
  left out.

## What it cannot tell

- Installation dates and proof, water test reports and cancellations are not
  recorded on invoices. A delivery date is not proof of installation.
- Hardness readings are what staff or customers typed in, not laboratory
  results.
- `opportunities` lists places with more enquiries than customers. Few
  Aquakart sales do **not** show low awareness, low use of other brands, or
  bad water. `customers: null` means below the floor, not zero.
