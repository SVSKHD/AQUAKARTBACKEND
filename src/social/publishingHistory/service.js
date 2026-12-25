import {
  addDays,
  localDate,
  monthStart,
  weekStart,
} from "../../content/lib/time.js";
import { MAX_RECORDS } from "./sources.js";
import {
  HISTORY_PLATFORMS,
  HISTORY_SOURCES,
  HISTORY_STATUSES,
  recordFromAsset,
  recordFromPost,
} from "./record.js";

// CRM → Social → Publishing history: filters, counts and pages over the
// records built from existing data. Read-only.

const GROUPS = ["day", "week", "month"];
const DEFAULT_BUCKETS = { day: 30, week: 12, month: 12 };
const MAX_BUCKETS = 92;
const MAX_TOPICS = 200;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const invalid = (field, message) =>
  Object.assign(new Error(message), {
    status: 400,
    code: "VALIDATION_FAILED",
    field,
  });

const one = (value) => (typeof value === "string" ? value.trim() : "");
const pick = (query, field, allowed) => {
  const value = one(query[field]);
  if (value && !allowed.includes(value))
    throw invalid(field, `${field} is one of ${allowed.join(", ")}`);
  return value;
};
const dateOf = (query, field) => {
  const value = one(query[field]);
  if (!value) return "";
  const parsed = DAY.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  if (
    !parsed ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  )
    throw invalid(field, `${field} is a date (YYYY-MM-DD)`);
  return value;
};
const intOf = (value, fallback, max) => {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number)
    ? Math.min(Math.max(number, 1), max)
    : fallback;
};

export const parseHistoryQuery = (query = {}) => {
  const filters = {
    from: dateOf(query, "from"),
    to: dateOf(query, "to"),
    platform: pick(query, "platform", HISTORY_PLATFORMS),
    source: pick(query, "source", HISTORY_SOURCES),
    status: pick(query, "status", HISTORY_STATUSES),
    topic: one(query.topic).slice(0, 300),
    q: one(query.q).slice(0, 200).toLowerCase(),
    groupBy: pick(query, "groupBy", GROUPS) || "day",
    page: intOf(query.page, 1, 100000),
    limit: intOf(query.limit, 20, 100),
  };
  if (filters.from && filters.to && filters.from > filters.to)
    throw invalid("to", "to is on or after from");
  return filters;
};

// Days are YYYY-MM-DD in the business time zone; weeks start on Monday.
export const bucketOf = (day, groupBy) =>
  groupBy === "month"
    ? monthStart(day)
    : groupBy === "week"
      ? weekStart(day)
      : day;
const nextBucket = (start, groupBy, step = 1) => {
  if (groupBy === "day") return addDays(start, step);
  if (groupBy === "week") return addDays(start, 7 * step);
  const [year, month] = start.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + step, 1))
    .toISOString()
    .slice(0, 10);
};

const sameTopic = (a, b) =>
  String(a || "").toLowerCase() === String(b || "").toLowerCase();

const matchesSearch = (record, q) =>
  !q ||
  [
    record.title,
    record.topic,
    record.source.client,
    ...record.platforms.flatMap((r) => [
      r.title,
      r.description,
      r.url,
      r.externalId,
      ...r.tags,
    ]),
  ].some((value) =>
    String(value || "")
      .toLowerCase()
      .includes(q),
  );

export const createPublishingHistory = ({
  sources,
  getSettings = async () => ({}),
  clock = () => new Date(),
}) => {
  const load = async (settings) => {
    const [posts, assets] = await Promise.all([
      sources.posts(),
      sources.directAssets(),
    ]);
    // Names for records that stored only the client's id.
    const ids = new Set();
    for (const row of [...posts, ...assets]) {
      const id = row.integration?.clientId || row.clientId;
      if (id) ids.add(id);
    }
    const clients = await sources.clients([...ids]);
    return {
      records: [
        ...posts.map((post) => recordFromPost(post, { clients, settings })),
        ...assets.map((asset) => recordFromAsset(asset, { clients })),
      ]
        .filter(Boolean)
        .sort(
          (a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id),
        ),
      truncated: posts.length >= MAX_RECORDS || assets.length >= MAX_RECORDS,
    };
  };

  return {
    async list(query) {
      const f = parseHistoryQuery(query);
      const settings = await getSettings().catch(() => ({}));
      const timezone = settings?.timezone || "Asia/Kolkata";
      const dayOf = (at) => localDate(new Date(at), timezone);
      const inRange = (day) =>
        (!f.from || day >= f.from) && (!f.to || day <= f.to);

      const { records, truncated } = await load(settings);

      // The platform results a filter is about: skipped destinations and
      // ones never sent to don't make a record "a YouTube record".
      const relevant = (record) =>
        record.platforms.filter(
          (r) =>
            !["skipped", "not_sent"].includes(r.status) &&
            (!f.platform || r.platform === f.platform),
        );
      // Live publications as { id, platform, day }.
      const livesOf = (list) =>
        list.flatMap((record) =>
          relevant(record)
            .filter((r) => r.status === "published" && r.publishedAt)
            .map((r) => ({
              id: record.id,
              platform: r.platform,
              day: dayOf(r.publishedAt),
            })),
        );
      // Unique content = distinct originals; publications = one for each
      // platform an original went live on.
      const countOf = (lives) => ({
        content: new Set(lives.map((live) => live.id)).size,
        publications: lives.length,
      });
      // A record belongs to a date range by any of its live dates; one
      // that isn't live yet, by its last try or planned time.
      const dated = (record) => {
        const lives = livesOf([record]);
        return lives.length
          ? lives.some((live) => inRange(live.day))
          : inRange(dayOf(record.date));
      };

      const found = records.filter(
        (record) => relevant(record).length && matchesSearch(record, f.q),
      );
      const bySource = (r) => !f.source || r.source.kind === f.source;
      const byTopic = (r) => !f.topic || sameTopic(r.topic, f.topic);
      const byStatus = (r) => !f.status || r.status === f.status;

      const undated = found.filter(
        (r) => bySource(r) && byTopic(r) && byStatus(r),
      );
      const items = undated.filter(dated);
      const lives = livesOf(items).filter((live) => inRange(live.day));

      const tally = (list, keys, keyOf) => {
        const out = Object.fromEntries(keys.map((key) => [key, 0]));
        for (const row of list) out[keyOf(row)] += 1;
        return out;
      };

      // Today / this week / this month ignore the date range, so they stay
      // "now" whatever period is being looked at.
      const today = dayOf(clock());
      const allLives = livesOf(undated);
      const since = (start) =>
        countOf(
          allLives.filter((live) => live.day >= start && live.day <= today),
        );

      const last = bucketOf(f.to || today, f.groupBy);
      let first = f.from
        ? bucketOf(f.from, f.groupBy)
        : nextBucket(last, f.groupBy, 1 - DEFAULT_BUCKETS[f.groupBy]);
      const earliest = nextBucket(last, f.groupBy, 1 - MAX_BUCKETS);
      const seriesTruncated = first < earliest;
      if (seriesTruncated) first = earliest;
      const buckets = new Map();
      for (
        let start = first;
        start <= last;
        start = nextBucket(start, f.groupBy)
      )
        buckets.set(start, []);
      for (const live of lives)
        buckets.get(bucketOf(live.day, f.groupBy))?.push(live);

      // Topics offered for the other filters in use.
      const topics = new Map();
      for (const record of found.filter(
        (r) => bySource(r) && byStatus(r) && dated(r),
      )) {
        if (!record.topic) continue;
        const key = record.topic.toLowerCase();
        const row = topics.get(key) || { topic: record.topic, count: 0 };
        row.count += 1;
        topics.set(key, row);
      }

      const pages = Math.max(1, Math.ceil(items.length / f.limit));
      const page = Math.min(f.page, pages);
      return {
        timezone,
        generatedAt: clock().toISOString(),
        items: items.slice((page - 1) * f.limit, page * f.limit),
        page,
        pages,
        limit: f.limit,
        total: items.length,
        summary: {
          ...countOf(lives),
          byPlatform: tally(lives, HISTORY_PLATFORMS, (l) => l.platform),
          bySource: tally(items, HISTORY_SOURCES, (r) => r.source.kind),
        },
        // Counts for the status switch: every filter but the status itself.
        statusCounts: tally(
          found.filter((r) => bySource(r) && byTopic(r) && dated(r)),
          HISTORY_STATUSES,
          (r) => r.status,
        ),
        periods: {
          today: since(today),
          week: since(bucketOf(today, "week")),
          month: since(bucketOf(today, "month")),
        },
        series: {
          groupBy: f.groupBy,
          truncated: seriesTruncated,
          buckets: [...buckets].map(([start, rows]) => ({
            start,
            ...countOf(rows),
          })),
        },
        topics: [...topics.values()]
          .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic))
          .slice(0, MAX_TOPICS),
        truncated,
      };
    },
  };
};
