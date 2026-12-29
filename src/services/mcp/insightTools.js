import * as z from "zod";
import AquaInvoice from "../../models/crm/invoice.js";
import AquaLead from "../../models/crm/lead.js";
import { MCP_SCOPES } from "./config.js";
import { BlogToolError } from "./errors.js";
import {
  MIN_CUSTOMERS,
  buildInvoiceIntelligence,
} from "../invoiceIntelligence.js";
import {
  buildEnquiryIntelligence,
  findOpportunities,
} from "../enquiryIntelligence.js";

// aquakart_sales_insights: privacy-safe totals for content planning. Reads
// invoices and leads, writes nothing, and returns no customer-level data.

const SCAN_LIMIT = 20000;

export const mongoInsightStore = {
  invoices: () =>
    AquaInvoice.find({})
      .select(
        "date createdAt quotation po paidStatus customerDetails.name customerDetails.phone customerDetails.phoneInternational customerDetails.address customerPhoneNormalized products.productName products.productQuantity",
      )
      .limit(SCAN_LIMIT)
      .maxTimeMS(15000)
      .lean(),
  leads: () =>
    AquaLead.find({})
      .select(
        "created_at contact_name phone phone_normalized email email_normalized lost_reason.category intake_events.message qualification.locality qualification.water_source qualification.hardness_ppm qualification.hardness_level qualification.water_problem",
      )
      .limit(SCAN_LIMIT)
      .maxTimeMS(15000)
      .lean(),
};

const dayOf = (value, end) => {
  if (!value) return null;
  const date = new Date(`${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    throw new BlogToolError("VALIDATION_FAILED", `${value} is not a date`);
  return date;
};

// Leads carry an exact time, so their day starts at midnight in India.
// Invoices carry a plain date, kept as midnight UTC.
const IST_MS = 5.5 * 60 * 60 * 1000;
const inIndia = (date) => date && new Date(date.getTime() - IST_MS);

export const createInsightTools = ({ store = mongoInsightStore } = {}) => ({
  salesInsights: async ({ from, to, minCustomers = MIN_CUSTOMERS }) => {
    const range = {
      from: dayOf(from, false),
      to: dayOf(to, true),
      minCustomers,
    };
    if (range.from && range.to && range.from > range.to)
      throw new BlogToolError("VALIDATION_FAILED", "from is after to");
    const [invoices, leads] = await Promise.all([
      store.invoices(),
      store.leads(),
    ]);
    const sales = buildInvoiceIntelligence(invoices, range);
    const enquiries = buildEnquiryIntelligence(leads, {
      ...range,
      from: inIndia(range.from),
      to: inIndia(range.to),
    });
    return {
      sales,
      enquiries,
      opportunities: findOpportunities(sales, enquiries),
      truncated: invoices.length >= SCAN_LIMIT || leads.length >= SCAN_LIMIT,
    };
  },
});

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const n = z.number();
const counts = { customers: n, units: n, orders: n };
const model = z.object({
  model: z.string(),
  category: z.string(),
  label: z.string(),
  ...counts,
});
const category = z.object({ category: z.string(), ...counts });
const topic = z.object({ topic: z.string(), people: n });

export const registerInsightTools = (register, insightTools) =>
  register(
    "aquakart_sales_insights",
    {
      title: "Sales and enquiry statistics",
      description: `Totals from confirmed invoices and CRM enquiries: customers and units by product, brand, quarter and locality, repeat customers, products bought together, and what people ask about. Counted by database code, not estimated. No names, phones, addresses or invoice numbers; localities under ${MIN_CUSTOMERS} customers are counted but never named. Plumbing, installation, service and spare parts are excluded, and so are quotations, purchase orders, unpaid, duplicate and test invoices. Few sales in a place is NOT evidence of low awareness or of its water quality. Installation dates and water tests are not on invoices.`,
      scopes: [MCP_SCOPES.insightsRead],
      input: z.strictObject({
        from: day.optional().describe("Invoice date from; default: all"),
        to: day.optional().describe("Invoice date to; default: today"),
        minCustomers: n
          .int()
          .min(MIN_CUSTOMERS)
          .max(100)
          .default(MIN_CUSTOMERS)
          .describe("Name only localities with at least this many customers"),
      }),
      output: z.object({
        ok: z.literal(true),
        correlationId: z.string(),
        sales: z.object({
          period: z.object({
            from: z.string().nullable(),
            to: z.string().nullable(),
          }),
          invoicesUsed: n,
          excludedInvoices: z.record(z.string(), n),
          excludedLines: n,
          unrecognisedLines: n,
          customers: n,
          repeatCustomers: n,
          models: z.array(model),
          categories: z.array(category),
          brands: z.array(z.object({ brand: z.string(), ...counts })),
          boughtTogether: z.record(z.string(), n),
          quarters: z.array(z.object({ quarter: z.string(), ...counts })),
          localities: z.array(
            z.object({
              name: z.string(),
              hyderabad: z.boolean(),
              ...counts,
              models: z.array(model),
              categories: z.array(category),
            }),
          ),
          localityCoverage: z.record(z.string(), n),
          notRecorded: z.array(z.string()),
        }),
        enquiries: z.object({
          people: n,
          ignored: n,
          topics: z.array(topic),
          waterSources: z.array(z.object({ source: z.string(), people: n })),
          hardnessLevels: z.array(z.object({ level: z.string(), people: n })),
          localities: z.array(
            z.object({
              name: z.string(),
              people: n,
              topics: z.array(topic),
              hardnessReadings: n.nullable(),
              medianHardnessPpm: n.nullable(),
            }),
          ),
          localitiesBelowFloor: n,
        }),
        opportunities: z.array(
          z.object({
            name: z.string(),
            enquiries: n,
            customers: n.nullable(),
            topics: z.array(topic),
          }),
        ),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
    },
    (args) => insightTools.salesInsights(args),
  );
