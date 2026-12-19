import ImageBudget from "../../models/content/imageBudget.js";
import ImageGeneration from "../../models/content/imageGeneration.js";

// Persistence for the image ledger and budget. Two implementations with the
// same methods: Mongo (production) and memory (tests, dry runs).
//
//   find(key)                       -> row | null
//   claim(fields)                   -> { claimed, row }  one live row per key
//   reserve({ provider, usd, capUsd, dailyLimit, day })
//                                   -> { ok, reason?, budget }
//   settle({ key, provider, estimatedUsd, costUsd, set }) -> row
//   budget(provider)                -> totals
//   list({ limit, status })         -> rows, newest first
//   resolve(key, { by })            -> row (uncertain/unstored -> abandoned)
//   reconcile(provider, { spentUsd, note, by }) -> totals
//
// Rows that may be retried (failed, refused, abandoned) are renamed to
// "<key>~<time>" when a new attempt claims the key, so the history and the
// costs already counted stay in the ledger.

const REOPENABLE = ["failed", "refused", "abandoned"];
const EMPTY_BUDGET = { spentUsd: 0, reservedUsd: 0, day: "", dayCount: 0 };
const money = (usd) => Math.round((Number(usd) || 0) * 1_000_000) / 1_000_000;

// Totals of ledger rows grouped by status: settled costs (every attempt,
// including renamed earlier tries) and estimates still held in flight.
const periodTotals = (groups) => {
  let spentUsd = 0;
  let reservedUsd = 0;
  for (const group of groups) {
    if (group._id === "reserved") reservedUsd += group.est || 0;
    else spentUsd += group.cost || 0;
  }
  return { spentUsd: money(spentUsd), reservedUsd: money(reservedUsd) };
};

const budgetView = (doc) => ({
  spentUsd: money(doc?.spentUsd),
  reservedUsd: money(Math.max(0, doc?.reservedUsd || 0)),
  day: doc?.day || "",
  dayCount: doc?.dayCount || 0,
  reconciliations: (doc?.reconciliations || []).slice(-10),
});

export const createMongoImageStore = ({
  Generation = ImageGeneration,
  Budget = ImageBudget,
  clock = Date.now,
} = {}) => ({
  async find(key) {
    return Generation.findOne({ key }).lean();
  },

  async claim(fields) {
    const { key } = fields;
    const old = await Generation.findOneAndUpdate(
      { key, status: { $in: REOPENABLE } },
      { $set: { key: `${key}~${clock()}` } },
      { new: true },
    ).lean();
    try {
      const row = await Generation.create({
        ...fields,
        status: "reserved",
        attempts: (old?.attempts || 0) + 1,
        reservedAt: new Date(clock()),
      });
      return { claimed: true, row: row.toObject() };
    } catch (error) {
      if (error?.code === 11000)
        return { claimed: false, row: await this.find(key) };
      throw error;
    }
  },

  async reserve({ provider, usd, capUsd, dailyLimit, day }) {
    await Budget.updateOne(
      { _id: provider },
      { $setOnInsert: { ...EMPTY_BUDGET, reconciliations: [] } },
      { upsert: true },
    );
    // One conditional update: the cap and the daily count are checked and
    // the reservation taken atomically.
    const doc = await Budget.collection.findOneAndUpdate(
      {
        _id: provider,
        $expr: {
          $and: [
            {
              $lte: [{ $add: ["$spentUsd", "$reservedUsd", usd] }, capUsd],
            },
            {
              $or: [
                { $ne: ["$day", { $literal: day }] },
                { $lt: ["$dayCount", dailyLimit] },
              ],
            },
          ],
        },
      },
      [
        {
          $set: {
            reservedUsd: { $add: ["$reservedUsd", usd] },
            dayCount: {
              $cond: [
                { $eq: ["$day", { $literal: day }] },
                { $add: ["$dayCount", 1] },
                1,
              ],
            },
            day: { $literal: day },
          },
        },
      ],
      { returnDocument: "after" },
    );
    const after = doc?.value !== undefined && doc?.ok ? doc.value : doc;
    if (after) return { ok: true, budget: budgetView(after) };
    const current = await Budget.findById(provider).lean();
    const dayFull =
      current?.day === day && (current?.dayCount || 0) >= dailyLimit;
    return {
      ok: false,
      reason: dayFull ? "DAILY_LIMIT" : "BUDGET_EXHAUSTED",
      budget: budgetView(current),
    };
  },

  async settle({ key, provider, estimatedUsd, costUsd, set }) {
    await Budget.collection.updateOne({ _id: provider }, [
      {
        $set: {
          reservedUsd: {
            $max: [0, { $subtract: ["$reservedUsd", estimatedUsd] }],
          },
          spentUsd: { $add: ["$spentUsd", costUsd] },
        },
      },
    ]);
    return Generation.findOneAndUpdate(
      { key },
      { $set: { ...set, costUsd, settledAt: new Date(clock()) } },
      { new: true },
    ).lean();
  },

  // Marks a row refused before anything was sent (no budget was taken).
  async refuse(key, error) {
    return Generation.findOneAndUpdate(
      { key, status: "reserved" },
      {
        $set: {
          status: "refused",
          error,
          costUsd: 0,
          settledAt: new Date(clock()),
        },
      },
      { new: true },
    ).lean();
  },

  async budget(provider) {
    return budgetView(await Budget.findById(provider).lean());
  },

  async list({ limit = 50, status } = {}) {
    return Generation.find(status ? { status } : {})
      .sort({ createdAt: -1 })
      .limit(Math.min(Math.max(limit, 1), 200))
      .lean();
  },

  async resolve(key, { by }) {
    return Generation.findOneAndUpdate(
      {
        key,
        $or: [
          { status: "uncertain" },
          { status: "succeeded", "asset.url": null },
        ],
      },
      {
        $set: {
          status: "abandoned",
          resolvedBy: by,
          resolvedAt: new Date(clock()),
        },
      },
      { new: true },
    ).lean();
  },

  // Spend between two local days (YYYY-MM-DD, inclusive) from the ledger.
  async periodSpend({ provider, fromDay, toDay }) {
    const groups = await Generation.aggregate([
      { $match: { provider, day: { $gte: fromDay, $lte: toDay } } },
      {
        $group: {
          _id: "$status",
          cost: { $sum: "$costUsd" },
          est: { $sum: "$estimatedUsd" },
        },
      },
    ]);
    return periodTotals(groups);
  },

  async reconcile(provider, { spentUsd, note, by }) {
    const current = await Budget.findById(provider).lean();
    await Budget.updateOne(
      { _id: provider },
      {
        $set: { spentUsd: money(spentUsd) },
        $setOnInsert: { reservedUsd: 0, day: "", dayCount: 0 },
        $push: {
          reconciliations: {
            at: new Date(clock()),
            by,
            previousSpentUsd: money(current?.spentUsd),
            spentUsd: money(spentUsd),
            note,
          },
        },
      },
      { upsert: true },
    );
    return this.budget(provider);
  },
});

// Same behaviour in memory. JavaScript runs one statement at a time, so
// each method is atomic like the Mongo updates.
export const createMemoryImageStore = ({ clock = Date.now } = {}) => {
  const rows = new Map();
  const budgets = new Map();
  const budgetOf = (provider) => {
    if (!budgets.has(provider))
      budgets.set(provider, { ...EMPTY_BUDGET, reconciliations: [] });
    return budgets.get(provider);
  };
  const copy = (row) => (row ? structuredClone(row) : null);
  return {
    rows,
    async find(key) {
      return copy(rows.get(key));
    },
    async claim(fields) {
      const existing = rows.get(fields.key);
      if (existing && !REOPENABLE.includes(existing.status))
        return { claimed: false, row: copy(existing) };
      if (existing) {
        rows.delete(fields.key);
        rows.set(`${fields.key}~${clock()}`, {
          ...existing,
          key: `${fields.key}~${clock()}`,
        });
      }
      const row = {
        costUsd: 0,
        costSource: "none",
        usage: null,
        error: {},
        asset: {},
        ...fields,
        status: "reserved",
        attempts: (existing?.attempts || 0) + 1,
        reservedAt: new Date(clock()),
        createdAt: new Date(clock()),
      };
      rows.set(fields.key, row);
      return { claimed: true, row: copy(row) };
    },
    async reserve({ provider, usd, capUsd, dailyLimit, day }) {
      const budget = budgetOf(provider);
      const count = budget.day === day ? budget.dayCount : 0;
      if (count >= dailyLimit)
        return { ok: false, reason: "DAILY_LIMIT", budget: budgetView(budget) };
      if (budget.spentUsd + budget.reservedUsd + usd > capUsd + 1e-9)
        return {
          ok: false,
          reason: "BUDGET_EXHAUSTED",
          budget: budgetView(budget),
        };
      budget.reservedUsd += usd;
      budget.day = day;
      budget.dayCount = count + 1;
      return { ok: true, budget: budgetView(budget) };
    },
    async settle({ key, provider, estimatedUsd, costUsd, set }) {
      const budget = budgetOf(provider);
      budget.reservedUsd = Math.max(0, budget.reservedUsd - estimatedUsd);
      budget.spentUsd += costUsd;
      const row = rows.get(key);
      Object.assign(row, set, { costUsd, settledAt: new Date(clock()) });
      return copy(row);
    },
    async refuse(key, error) {
      const row = rows.get(key);
      if (row?.status !== "reserved") return copy(row);
      Object.assign(row, { status: "refused", error, costUsd: 0 });
      return copy(row);
    },
    async budget(provider) {
      return budgetView(budgetOf(provider));
    },
    async list({ limit = 50, status } = {}) {
      return [...rows.values()]
        .filter((row) => !status || row.status === status)
        .reverse()
        .slice(0, limit)
        .map(copy);
    },
    async resolve(key, { by }) {
      const row = rows.get(key);
      if (
        !row ||
        !(
          row.status === "uncertain" ||
          (row.status === "succeeded" && !row.asset?.url)
        )
      )
        return null;
      Object.assign(row, { status: "abandoned", resolvedBy: by });
      return copy(row);
    },
    async periodSpend({ provider, fromDay, toDay }) {
      const groups = new Map();
      for (const row of rows.values()) {
        if (row.provider !== provider || !row.day) continue;
        if (row.day < fromDay || row.day > toDay) continue;
        const group = groups.get(row.status) || {
          _id: row.status,
          cost: 0,
          est: 0,
        };
        group.cost += row.costUsd || 0;
        group.est += row.estimatedUsd || 0;
        groups.set(row.status, group);
      }
      return periodTotals([...groups.values()]);
    },
    async reconcile(provider, { spentUsd, note, by }) {
      const budget = budgetOf(provider);
      budget.reconciliations.push({
        at: new Date(clock()),
        by,
        previousSpentUsd: budget.spentUsd,
        spentUsd,
        note,
      });
      budget.spentUsd = spentUsd;
      return budgetView(budget);
    },
  };
};
