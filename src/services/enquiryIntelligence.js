import { createHash } from "node:crypto";
import { normalizeIndianPhone } from "../utils/invoiceAccess.js";
import { MIN_CUSTOMERS, localityOf } from "./invoiceIntelligence.js";

// What people ask about, from CRM leads: water source, hardness readings,
// the appliance or problem they mention, and where. Totals only; the same
// floor as invoice statistics applies to every named locality.

const TOPICS = {
  geyser: /geyser|water heater|గీజర్/i,
  "washing machine": /washing machine|laundry|వాషింగ్/i,
  dishwasher: /dish\s?washer|డిష్/i,
  "tap or shower": /\btaps?\b|shower|faucet|కుళాయి|షవర్/i,
  "tank or sump": /\btank\b|\bsump\b|ట్యాంక్/i,
  "pump or pressure": /\bpump\b|pressure|ప్రెషర్/i,
  "scale or white marks": /scal(?:e|ing)|white (?:mark|stain|spot)|తెల్ల/i,
  "iron or reddish water":
    /\biron\b|rust|reddish|yellow(?:ish)? (?:water|stain)|ఇనుము/i,
  "mud or sand": /\bmud|\bsand\b|sediment|turbid|మట్టి|ఇసుక/i,
  "drinking water": /drinking|\bro\b|purifier|తాగే/i,
};
const DUPLICATE_OR_TEST = /\b(test|dummy|demo|sample|asdf)\b/i;

const personOf = (lead) => {
  const phone = normalizeIndianPhone(lead.phone_normalized || lead.phone || "");
  const key = phone || String(lead.email_normalized || lead.email || "").trim();
  return createHash("sha256")
    .update(`l:${key || lead._id}`)
    .digest("hex");
};
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};
const tally = (map, key, person) => {
  if (!key) return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(person);
};
const ranked = (map, name, floor = 1) =>
  [...map]
    .map(([key, people]) => ({ [name]: key, people: people.size }))
    .filter((row) => row.people >= floor)
    .sort((a, b) => b.people - a.people);

export const buildEnquiryIntelligence = (
  leads,
  { from = null, to = null, minCustomers = MIN_CUSTOMERS } = {},
) => {
  const floor = Math.max(MIN_CUSTOMERS, minCustomers);
  const people = new Set();
  const topics = new Map();
  const sources = new Map();
  const levels = new Map();
  const places = new Map();
  let ignored = 0;

  for (const lead of leads) {
    const at = lead.created_at ? new Date(lead.created_at) : null;
    if ((from && (!at || at < from)) || (to && (!at || at > to))) continue;
    if (
      lead.lost_reason?.category === "duplicate" ||
      DUPLICATE_OR_TEST.test(String(lead.contact_name || ""))
    ) {
      ignored += 1;
      continue;
    }
    const person = personOf(lead);
    const q = lead.qualification || {};
    people.add(person);
    const words = [
      q.water_problem,
      ...(lead.intake_events || []).map((event) => event?.message),
    ].join(" ");
    const asked = Object.keys(TOPICS).filter((t) => TOPICS[t].test(words));
    for (const topic of asked) tally(topics, topic, person);
    const source = q.water_source === "unknown" ? "" : q.water_source;
    const level = q.hardness_level === "unknown" ? "" : q.hardness_level;
    tally(sources, source, person);
    tally(levels, level, person);
    const where = localityOf(q.locality);
    if (where) {
      if (!places.has(where.name))
        places.set(where.name, {
          people: new Set(),
          ppm: new Map(),
          topics: new Map(),
        });
      const place = places.get(where.name);
      place.people.add(person);
      // As entered by staff or the customer; not a laboratory result.
      if (Number(q.hardness_ppm) > 0)
        place.ppm.set(person, Number(q.hardness_ppm));
      for (const topic of asked) tally(place.topics, topic, person);
    }
  }

  const named = [...places].filter(([, row]) => row.people.size >= floor);
  return {
    people: people.size,
    ignored,
    topics: ranked(topics, "topic"),
    waterSources: ranked(sources, "source"),
    hardnessLevels: ranked(levels, "level"),
    localities: named
      .map(([name, row]) => ({
        name,
        people: row.people.size,
        topics: ranked(row.topics, "topic", floor),
        hardnessReadings: row.ppm.size >= floor ? row.ppm.size : null,
        medianHardnessPpm:
          row.ppm.size >= floor ? median(row.ppm.values()) : null,
      }))
      .sort((a, b) => b.people - a.people),
    localitiesBelowFloor: places.size - named.length,
  };
};

// Places where people ask but few have bought from Aquakart. This says
// nothing about awareness, other sellers or the water itself.
export const findOpportunities = (sales, enquiries) => {
  const bought = new Map(sales.localities.map((l) => [l.name, l.customers]));
  return enquiries.localities
    .map(({ name, people, topics }) => ({
      name,
      enquiries: people,
      customers: bought.get(name) ?? null,
      topics,
    }))
    .filter((row) => row.customers === null || row.customers < row.enquiries)
    .sort((a, b) => b.enquiries - a.enquiries);
};
