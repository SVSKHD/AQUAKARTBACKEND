import { createHash } from "node:crypto";
import { normalizeIndianPhone } from "../utils/invoiceAccess.js";
import { parseInvoicePurchaseDate } from "./serviceReminders.js";

// Sales statistics from invoices for content planning and CRM reports. Pure
// functions: the caller loads the invoices. Only totals leave this module: no
// names, phones, emails, addresses or invoice numbers. A locality with fewer
// than MIN_CUSTOMERS customers is never named, so a total cannot point at one
// household. See docs/INVOICE_INTELLIGENCE.md for the rules.

export const MIN_CUSTOMERS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

// Lines that are never counted as a product sale. Checked before MODELS.
const EXCLUDED =
  /plumb|labou?r|install|servic|repair|\bamc\b|cartridge|candle|membrane|spare|fitting|connector|\bpipes?\b|valve|bypass|elbow|\btee\b|\bsalt\b|accessor|resin (?:refill|change|replace)|filter media|\bfan\b|heat pump|geyser|crompton/i;

// First match wins. [id, category, label, pattern]
const MODELS = [
  ["softener-washing", "softener", "Washing machine softener", /washing/i],
  [
    "softener-100",
    "softener",
    "Automatic softener 100L",
    /soft\S*.*\b100\s?l?\b|\b100\s?l\b.*soft/i,
  ],
  [
    "sand-automatic",
    "sand_filter",
    "Automatic sand filter",
    /auto\S*.*sand[\s-]*filter|sand[\s-]*filter.*auto/i,
  ],
  ["sand", "sand_filter", "Sand filter", /sand[\s-]*filter/i],
  ["iron", "iron_filter", "Iron filter", /\biron\b/i],
  [
    "softener-40",
    "softener",
    "Automatic softener 40L",
    /(?:soft|auto).*\b40\s?l?\b|\b40\s?l\b.*soft/i,
  ],
  [
    "softener-25",
    "softener",
    "Automatic softener 25L",
    /(?:soft|auto).*\b25\s?l?\b|\b25\s?l\b.*soft/i,
  ],
  [
    "softener-8",
    "softener",
    "Automatic softener 8L",
    /(?:soft|auto).*\b8\s?l?\b|\b8\s?l\b.*soft/i,
  ],
  [
    "softener-manual",
    "softener",
    "Bathroom softener (manual, 5.5L)",
    /bathroom.*soft.*(?:5\.5|manual)|5\.5\s?l.*soft|manual.*soft|^kbs$/i,
  ],
  ["softener-other", "softener", "Softener, model not stated", /soft[ae]?n/i],
  [
    "pressure",
    "pressure_pump",
    "Pressure pump",
    /pressure|grundfos|booster|bootser/i,
  ],
  [
    "ro",
    "ro_purifier",
    "RO purifier",
    /\bro\b|purifier|sterling|excell|grand\s?star|galaxy|\bpearl\b|grand\s?plus/i,
  ],
];

export const classifyProduct = (name) => {
  const text = String(name || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return { kind: "excluded" };
  if (EXCLUDED.test(text)) return { kind: "excluded" };
  const hit = MODELS.find(([, , , pattern]) => pattern.test(text));
  return hit
    ? { kind: "product", model: hit[0], category: hit[1], label: hit[2] }
    : { kind: "unknown" };
};
export const MODEL_LABELS = Object.fromEntries(
  MODELS.map(([id, category, label]) => [id, { category, label }]),
);

// Localities with the spellings staff use. The most specific name comes first:
// the first match wins. Only names written in the address count; a building
// name is used only where it stands for exactly one place.
const LOCALITIES = [
  [
    "Bandlaguda Jagir and Peeramcheruvu",
    /bandl[ea]*guda|p[ei]+ramch\w*|peermach\w*|pbel|appa junction/,
  ],
  ["Financial District", /financial dist\w*/],
  ["Nanakramguda", /nanakramguda/],
  ["Kokapet", /kokapet|rajapushpa atria/],
  ["Narsingi", /nar?sini?gi|narsingi|provincia/],
  ["Manikonda", /manikonda/],
  ["Puppalaguda", /pupp?al[ae]*guda/],
  ["Neknampur and Alkapur", /neknampur|alkapuri?/],
  ["Kismatpur", /kismathpur|kismatpur/],
  ["Gandipet", /gandipet/],
  ["Attapur and Upparpally", /attapur|upparpally/],
  ["Rajendranagar", /rajendra?\s?nagar/],
  ["Langar Houz", /lang[ae]r\s?h\w+/],
  ["Shaikpet", /shai[kp]+e?t/],
  ["Tolichowki", /toli\s?chowki/],
  ["Khajaguda", /khajaguda/],
  ["Gachibowli", /ga?o?u?chi\s?bo[wu]li/],
  ["Kondapur", /kondapur/],
  ["Hafeezpet", /hafeezpet/],
  ["Gopanpally", /gopanpally/],
  ["Tellapur", /tellapur|rajapushpa imperia/],
  ["Nallagandla", /nallaga?n[dl]+a/],
  ["Lingampally", /lingampally/],
  ["Chandanagar", /chanda\s?nagar/],
  ["Miyapur", /miyapur/],
  ["Bachupally", /bachupally/],
  ["Mallampet", /mallampet/],
  ["Nizampet", /nizampet/],
  ["Pragathi Nagar", /prag[ae]?thi\s?nagar/],
  ["KPHB", /kphb/],
  ["Kukatpally", /kukatpally/],
  ["Moosapet", /moosapet/],
  ["Madhapur", /madhapur/],
  ["Hitec City", /hi-?\s?tech?\s?city/],
  ["Jubilee Hills", /jub[il]+e+\s?hills?/],
  ["Banjara Hills", /banjara\s?hills?/],
  ["Somajiguda", /somajiguda/],
  ["Khairatabad", /khair[at]*h?abad/],
  ["Ameerpet", /ameerpet/],
  ["Amberpet", /amb[ea]rpet/],
  ["Kothapet", /kothapet/],
  ["LB Nagar", /\bl\.?\s?b\.?\s?nagar/],
  ["Sainikpuri", /sainikpuri/],
  ["Yapral and Kowkoor", /yapral|kowkoor/],
  ["Malkajgiri", /malkajgiri/],
  ["Kompally", /kompally/],
  ["Shamirpet", /shamirpet/],
  ["Aliabad", /aliabad/],
  ["Tukkuguda", /t(?:h?u|hi)kk?uguda/],
  ["Shadnagar", /shad\s?nagar/],
  ["Moinabad", /moinabad/],
  ["Mokila", /mokila/],
  ["Sultanpur", /sult[ah]na?pur/],
  ["Ameenpur", /ameenpur/],
  ["Beeramguda", /bee?ramguda|beerumguda/],
  ["Patancheru", /patancheru?u?/],
];
// Outside Hyderabad, checked first: "MG Road, Vijayawada" is not Hyderabad.
const OTHER_TOWNS = [
  ["Vijayawada", /vijayawada|bezawada/],
  ["Kurnool", /kurnool/],
  ["Adoni", /\badoni\b/],
  ["Eluru", /eluru/],
  ["Khammam", /kham+am/],
  ["Karimnagar", /karim\s?nagar/],
  ["Nellore", /nellore/],
  ["Jaggayyapeta", /jaggay+apet/],
  ["Miryalaguda", /mirya?l[ae]?guda/],
  ["Suryapet", /suryapet/],
  ["Warangal", /warangal/],
  ["Hindupur", /hindupur/],
  ["Amalapuram", /amalapuram/],
  ["Wanaparthy", /wanaparthy/],
  ["Medak", /\bmedak\b/],
  ["Bhongir", /bhongir/],
  ["Guntur", /guntur/],
  ["Tirupati", /tirupath?i/],
  ["Visakhapatnam", /visakhapatnam|vizag/],
];

export const localityOf = (address) => {
  const text = String(address || "")
    .toLowerCase()
    .replace(/[^a-z0-9.\s-]/g, " ")
    .replace(/\s+/g, " ");
  const town = OTHER_TOWNS.find(([, pattern]) => pattern.test(text));
  const place = LOCALITIES.find(([, pattern]) => pattern.test(text));
  // A district name beside a Hyderabad locality is part of that address.
  if (place && !(town && town[0] !== "Medak" && !/hyderabad/.test(text)))
    return { name: place[0], hyderabad: true };
  if (town) return { name: town[0], hyderabad: false };
  return null;
};

const customerKey = (invoice) => {
  const details = invoice.customerDetails || {};
  const phone =
    normalizeIndianPhone(
      invoice.customerPhoneNormalized || details.phone || "",
    ) || String(details.phoneInternational || "").replace(/\D/g, "");
  // Placeholder numbers such as 9999999999 belong to nobody.
  if (phone && !/^(\d)\1+$/.test(phone.slice(-10)))
    return createHash("sha256").update(`c:${phone}`).digest("hex");
  return null;
};

const DUMMY = /\b(test|dummy|demo|sample|asdf)\b/i;
const CONFIRMED = new Set(["paid", "partial"]);

const add = (map, key, make) => {
  if (!map.has(key)) map.set(key, make());
  return map.get(key);
};
const bucket = () => ({ customers: new Set(), units: 0, orders: 0 });
const count = (row, customer, units) => {
  row.customers.add(customer);
  row.units += units;
  row.orders += 1;
};
const plain = ({ customers, units, orders }) => ({
  customers: customers.size,
  units,
  orders,
});
const byCustomers = (a, b) => b.customers - a.customers || b.units - a.units;

// from/to: inclusive Dates on the invoice's own date.
export const buildInvoiceIntelligence = (
  invoices,
  { from = null, to = null, minCustomers = MIN_CUSTOMERS } = {},
) => {
  const floor = Math.max(MIN_CUSTOMERS, minCustomers);
  const excluded = {
    quotation: 0,
    purchaseOrder: 0,
    dummy: 0,
    notConfirmed: 0,
    noDate: 0,
    noCustomer: 0,
    noProduct: 0,
    duplicate: 0,
  };
  const models = new Map();
  const categories = new Map();
  const quarters = new Map();
  const places = new Map();
  const brands = new Map();
  const customers = new Map();
  const combos = new Map();
  const unknown = { lines: 0 };
  const excludedLines = { lines: 0 };
  const seen = new Map();
  let used = 0;
  let placed = 0;
  let first = null;
  let last = null;

  const dated = invoices
    .map((invoice) => ({ invoice, date: parseInvoicePurchaseDate(invoice) }))
    .sort((a, b) => (a.date || 0) - (b.date || 0));

  for (const { invoice, date } of dated) {
    if (date && ((from && date < from) || (to && date > to))) continue;
    const details = invoice.customerDetails || {};
    const skip = (reason) => {
      excluded[reason] += 1;
    };
    if (invoice.quotation) skip("quotation");
    else if (invoice.po) skip("purchaseOrder");
    else if (DUMMY.test(`${details.name || ""} ${details.address || ""}`))
      skip("dummy");
    else if (
      !CONFIRMED.has(
        String(invoice.paidStatus || "")
          .trim()
          .toLowerCase(),
      )
    )
      skip("notConfirmed");
    else if (!date) skip("noDate");
    else {
      const customer = customerKey(invoice);
      const lines = new Map();
      for (const product of invoice.products || []) {
        const kind = classifyProduct(product.productName);
        if (kind.kind === "excluded") excludedLines.lines += 1;
        else if (kind.kind === "unknown") unknown.lines += 1;
        else {
          const row = add(lines, kind.model, () => ({ ...kind, units: 0 }));
          row.units += Math.max(1, Number(product.productQuantity) || 1);
          row.brand = /grundfos/i.test(product.productName)
            ? "Grundfos"
            : /kent/i.test(product.productName)
              ? "Kent"
              : "Not stated";
        }
      }
      const signature = `${customer}|${[...lines.values()]
        .map((l) => `${l.model}x${l.units}`)
        .sort()
        .join(",")}`;
      const before = seen.get(signature);
      if (!customer) skip("noCustomer");
      else if (!lines.size) skip("noProduct");
      else if (before && date - before <= DAY_MS) skip("duplicate");
      else {
        seen.set(signature, date);
        used += 1;
        first = first || date;
        last = date;
        add(customers, customer, () => new Set()).add(
          date.toISOString().slice(0, 10),
        );
        const quarter = `${date.getUTCFullYear()}-Q${Math.floor(date.getUTCMonth() / 3) + 1}`;
        const where = localityOf(details.address);
        if (where) placed += 1;
        const cats = new Map();
        for (const line of lines.values()) {
          count(add(models, line.model, bucket), customer, line.units);
          count(add(brands, line.brand, bucket), customer, line.units);
          cats.set(line.category, (cats.get(line.category) || 0) + line.units);
          if (where) {
            const place = add(places, where.name, () => ({
              hyderabad: where.hyderabad,
              all: bucket(),
              models: new Map(),
              categories: new Map(),
            }));
            count(add(place.models, line.model, bucket), customer, line.units);
          }
        }
        const units = [...lines.values()].reduce((n, l) => n + l.units, 0);
        count(add(quarters, quarter, bucket), customer, units);
        for (const [category, n] of cats) {
          count(add(categories, category, bucket), customer, n);
          if (where)
            count(
              add(places.get(where.name).categories, category, bucket),
              customer,
              n,
            );
        }
        if (where) count(places.get(where.name).all, customer, units);
        const have = add(combos, customer, () => new Set());
        for (const category of cats.keys()) have.add(category);
      }
    }
  }

  const listModels = (map, min = 1) =>
    [...map]
      .map(([model, row]) => ({ model, ...MODEL_LABELS[model], ...plain(row) }))
      .filter((row) => row.customers >= min)
      .sort(byCustomers);
  const named = [...places].filter(
    ([, row]) => row.all.customers.size >= floor,
  );
  const together = (...wanted) =>
    [...combos.values()].filter((set) => wanted.every((c) => set.has(c)))
      .length;

  return {
    period: {
      from: first ? first.toISOString().slice(0, 10) : null,
      to: last ? last.toISOString().slice(0, 10) : null,
    },
    invoicesUsed: used,
    excludedInvoices: excluded,
    excludedLines: excludedLines.lines,
    unrecognisedLines: unknown.lines,
    customers: customers.size,
    // Bought on two or more different days.
    repeatCustomers: [...customers.values()].filter((days) => days.size > 1)
      .length,
    models: listModels(models),
    categories: [...categories]
      .map(([category, row]) => ({ category, ...plain(row) }))
      .sort(byCustomers),
    brands: [...brands]
      .map(([brand, row]) => ({ brand, ...plain(row) }))
      .sort(byCustomers),
    boughtTogether: {
      softenerAndSandFilter: together("softener", "sand_filter"),
      softenerAndPressurePump: together("softener", "pressure_pump"),
      softenerAndRoPurifier: together("softener", "ro_purifier"),
    },
    quarters: [...quarters]
      .map(([quarter, row]) => ({ quarter, ...plain(row) }))
      .sort((a, b) => a.quarter.localeCompare(b.quarter)),
    localities: named
      .map(([name, row]) => ({
        name,
        hyderabad: row.hyderabad,
        ...plain(row.all),
        // Per-model numbers obey the same floor.
        models: listModels(row.models, floor),
        categories: [...row.categories]
          .map(([category, c]) => ({ category, ...plain(c) }))
          .filter((c) => c.customers >= floor)
          .sort(byCustomers),
      }))
      .sort(byCustomers),
    localityCoverage: {
      invoicesPlaced: placed,
      invoicesNotPlaced: used - placed,
      // Counted, never named. Few Aquakart sales are not evidence of low
      // awareness or of water quality in a place.
      localitiesBelowFloor: places.size - named.length,
      minimumCustomers: floor,
    },
    notRecorded: ["installation date", "water test results", "cancellations"],
  };
};
