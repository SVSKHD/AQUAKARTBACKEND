import { BoardError } from "../board.js";
import {
  addDays,
  localDate,
  monthEnd,
  monthStart,
  slotInstant,
  weekStart,
} from "../lib/time.js";
import { festivalSlot } from "../settings.js";
import { RUNNABLE, jobKey } from "../statuses.js";
import {
  MAX_FORECAST_DAYS,
  PIPELINE,
  daysBetween,
  estimateFor,
  festivalDates,
  festivalLeadDays,
  festivalPostAt,
  projectOccurrences,
} from "./forecast.js";
import {
  CERTAINTIES,
  ITEM_TYPES,
  PLATFORMS,
  blogItem,
  byTime,
  jobItem,
  jobType,
  ledgerCost,
  matchesFilters,
  postItem,
  projectedItem,
} from "./items.js";

// Content Calendar (CRM Blog Automation → Calendar). A read model over the
// records that already exist: content_jobs (the scheduler's queue), social
// posts, blogs and the paid-image ledger, plus occurrences projected from
// the settings. It keeps no events of its own. The two actions it adds
// (skip one occurrence, move one blog slot's times) write to content_jobs,
// the table the dispatcher reads, so the calendar never drifts from the
// real schedule.

export const MAX_RANGE_DAYS = 120;
const MAX_ITEMS = 2000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const HISTORY_SHOWN = 10;
const usd = (value) => Math.round((Number(value) || 0) * 1_000_000) / 1_000_000;

const listParam = (value, allowed) => {
  if (value === undefined || value === null || value === "") return [];
  const list = (Array.isArray(value) ? value : String(value).split(","))
    .map((entry) => String(entry).trim())
    .filter(Boolean);
  const bad = list.filter((entry) => !allowed.includes(entry));
  if (bad.length)
    throw new BoardError("INVALID_FILTER", `Unknown value: ${bad.join(", ")}`);
  return list;
};

export const parseFilters = (query = {}) => ({
  types: listParam(query.types, [...ITEM_TYPES, ...PLATFORMS]),
  platforms: listParam(query.platforms, PLATFORMS),
  stages: listParam(query.stages, PIPELINE),
  certainty: listParam(query.certainty, CERTAINTIES),
  source: ["actual", "projected"].includes(query.source) ? query.source : null,
  festival: query.festival ? String(query.festival).slice(0, 60) : null,
  campaign: query.campaign ? String(query.campaign).slice(0, 120) : null,
  provider: query.provider ? String(query.provider).slice(0, 40) : null,
  approval: ["pending", "approved", "rejected", "not_yet"].includes(
    query.approval,
  )
    ? query.approval
    : null,
  q: query.q ? String(query.q).trim().slice(0, 120) : null,
});

const checkRange = (from, to, maxDays = MAX_RANGE_DAYS) => {
  if (!DATE.test(String(from || "")) || !DATE.test(String(to || "")))
    throw new BoardError("INVALID_RANGE", "from and to must be YYYY-MM-DD");
  if (from > to)
    throw new BoardError("INVALID_RANGE", "from must not be after to");
  if (daysBetween(from, to) > maxDays)
    throw new BoardError(
      "RANGE_TOO_LONG",
      `Ask for at most ${maxDays} days at a time`,
    );
};

const groupBy = (rows, keyOf) => {
  const map = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
};

// sources: how records are read (Mongo in production, arrays in tests).
//   jobs({ fromDate, toDate })         content jobs dated in the range
//   jobsByStatus(statuses, { since })  e.g. running or failed jobs
//   jobOutputs(jobIds)                 [{ job, stage, data }]
//   posts({ fromAt, toAt })            social posts touching the range
//   postsWhere(kind, { now, limit })   "scheduled" | "awaiting" | "failed"
//   blogs({ fromAt, toAt })            blogs created/published in the range
//   ledger({ fromDay, toDay })         image ledger rows
//   ledgerByJobs(keys)                 image ledger rows of these jobs
//   imageBudget()                      totals from content_image_budget
//   counts()                           { blogDrafts, postDrafts }
//   history({ limit, before })         finished jobs and posts
//   findJob(key) / insertJob(doc) / updateJob(filter, update) / deleteJob(filter)
export const createContentCalendar = ({
  sources,
  settingsService,
  clock = Date.now,
}) => {
  const settingsOf = () => settingsService.getContentSettings();

  // Everything in a range, merged and de-duplicated.
  const collect = async (settings, from, to) => {
    const tz = settings.timezone || "Asia/Kolkata";
    const now = clock();
    const fromAt = slotInstant(from, "00:00", tz);
    const toAt = slotInstant(addDays(to, 1), "00:00", tz);
    const [jobs, posts, blogs] = await Promise.all([
      sources.jobs({ fromDate: from, toDate: to }),
      sources.posts({ fromAt, toAt }),
      sources.blogs({ fromAt, toAt }),
    ]);
    const outputRows = jobs.length
      ? await sources.jobOutputs(jobs.map((job) => job._id))
      : [];
    const outputsByJob = new Map();
    for (const row of outputRows) {
      const id = String(row.job);
      if (!outputsByJob.has(id)) outputsByJob.set(id, {});
      outputsByJob.get(id)[row.stage] = row.data || {};
    }
    const ledgerRows = jobs.length
      ? await sources.ledgerByJobs(jobs.map((job) => job.key))
      : [];
    const ledgerByJob = groupBy(ledgerRows, (row) => row.jobKey);

    // A post made by a job shows once, as the post (it carries the job key
    // and its costs); a blog drafted by a job shows once, as the job.
    const postJob = new Map();
    const jobBlogs = new Set();
    for (const job of jobs) {
      const draft = outputsByJob.get(String(job._id))?.draft || {};
      if (draft.postId) postJob.set(String(draft.postId), job.key);
      if (draft.blogId) jobBlogs.add(String(draft.blogId));
      if (job.blog) jobBlogs.add(String(job.blog));
    }
    const postIds = new Set(posts.map((post) => String(post._id)));

    const items = [];
    for (const job of jobs) {
      const outputs = outputsByJob.get(String(job._id)) || {};
      if (outputs.draft?.postId && postIds.has(String(outputs.draft.postId)))
        continue;
      items.push(
        jobItem(job, {
          outputs,
          ledger: ledgerCost(ledgerByJob.get(job.key)),
          settings,
          now,
        }),
      );
    }
    for (const post of posts) {
      const key = postJob.get(String(post._id)) || null;
      items.push(
        postItem(post, {
          jobKey: key,
          ledger: key ? ledgerCost(ledgerByJob.get(key)) : null,
          timezone: tz,
        }),
      );
    }
    for (const blog of blogs)
      if (!jobBlogs.has(String(blog._id)))
        items.push(blogItem(blog, { timezone: tz }));

    const existingKeys = new Set(jobs.map((job) => job.key));
    for (const occurrence of projectOccurrences(settings, {
      from,
      to,
      now,
      existingKeys,
    }))
      items.push(projectedItem(occurrence));

    return items.filter((item) => item.date >= from && item.date <= to);
  };

  // Upcoming festivals from settings, with their greeting job when made.
  const festivalsAhead = async (settings, days = 60) => {
    const today = localDate(clock(), settings.timezone);
    const to = addDays(today, days);
    const festivals = settings.festivals || { list: [] };
    const rows = [];
    for (const festival of festivals.list || [])
      for (const date of festivalDates(festival, today, to))
        rows.push({
          name: festival.name,
          date,
          category: festival.category || "custom",
          recurrence: festival.recurrence || "once",
          enabled: Boolean(festival.enabled && festivals.enabled),
          leadDays: festivalLeadDays(festival, festivals),
          postAt: festivalPostAt(festival, festivals),
          generateFrom: addDays(date, -festivalLeadDays(festival, festivals)),
          dateSource: festival.dateSource || null,
          note: festival.note || null,
          style: festival.style || null,
          key: jobKey(date, festivalSlot(festival.name)),
        });
    rows.sort((a, b) => a.date.localeCompare(b.date));
    const jobs = rows.length
      ? await sources.jobs({ fromDate: today, toDate: to })
      : [];
    const byKey = new Map(jobs.map((job) => [job.key, job]));
    // Lunar festivals need a date entered for each year; say when the next
    // year's date is missing.
    const missingNextYear = (festivals.list || [])
      .filter(
        (f) =>
          f.enabled &&
          f.recurrence !== "fixed" &&
          f.date < today &&
          !(festivals.list || []).some(
            (other) => other.name === f.name && other.date >= today,
          ),
      )
      .map((f) => f.name);
    return {
      list: rows.map((row) => {
        const job = byKey.get(row.key);
        return {
          ...row,
          job: job ? { key: job.key, status: job.status, stage: null } : null,
        };
      }),
      needsDate: [...new Set(missingNextYear)],
    };
  };

  // ---------------------------------------------------------------- budget

  const budgetSummary = async ({ from, to, horizonDays = 30 } = {}) => {
    const settings = await settingsOf();
    const tz = settings.timezone || "Asia/Kolkata";
    const gen = settings.imageGeneration || {};
    const limits = gen.budget || {};
    const today = localDate(clock(), tz);
    const rangeFrom = from || addDays(today, -29);
    const rangeTo = to || today;
    checkRange(rangeFrom, rangeTo, 366);
    const horizon = Math.min(
      Math.max(1, Number(horizonDays) || 30),
      MAX_FORECAST_DAYS,
    );
    const week = { from: weekStart(today), to: addDays(weekStart(today), 6) };
    const month = { from: monthStart(today), to: monthEnd(today) };
    const loadFrom = [rangeFrom, week.from, month.from].sort()[0];
    const loadTo = [rangeTo, today].sort().reverse()[0];
    const [rows, totals] = await Promise.all([
      sources.ledger({ fromDay: loadFrom, toDay: loadTo }),
      sources.imageBudget(),
    ]);

    const sum = (list) => {
      const cost = ledgerCost(list);
      return {
        actualUsd: cost.actualUsd,
        settledEstimateUsd: cost.settledEstimateUsd,
        reservedUsd: cost.reservedUsd,
        spentUsd: usd(cost.actualUsd + cost.settledEstimateUsd),
        pictures: cost.pictures,
        uncertain: cost.uncertain,
      };
    };
    const within = (a, b) => rows.filter((row) => row.day >= a && row.day <= b);
    const inRange = within(rangeFrom, rangeTo);
    const breakdown = (keyOf) =>
      [...groupBy(inRange, keyOf).entries()]
        .map(([key, list]) => ({ key, ...sum(list) }))
        .sort((a, b) => b.spentUsd - a.spentUsd);
    const daily = [];
    const byDay = groupBy(inRange, (row) => row.day);
    for (let day = rangeFrom; day <= rangeTo; day = addDays(day, 1))
      daily.push({ day, ...sum(byDay.get(day) || []) });

    // Forecast: projected occurrences from now, plus real jobs that have not
    // reached their picture step yet (each counted once: a projection with a
    // real job is dropped by projectOccurrences).
    const horizonTo = addDays(today, horizon - 1);
    const pending = await sources.jobs({ fromDate: today, toDate: horizonTo });
    const occurrences = projectOccurrences(settings, {
      from: today,
      to: horizonTo,
      now: clock(),
      existingKeys: new Set(pending.map((job) => job.key)),
    });
    const kindOf = { blog: "blog", banner: "blog", festival: "festival" };
    const future = [
      ...occurrences.map((o) => ({
        day: o.date,
        type: o.type,
        expectedUsd: o.cost.expectedUsd,
        maxUsd: o.cost.maxUsd,
        unavailable: o.cost.unavailable,
        source: "projected",
      })),
      ...pending
        .filter((job) => ["planned", "text_ready"].includes(job.status))
        .map((job) => {
          const type = jobType(job, settings);
          const estimate = estimateFor(settings, kindOf[type] || "social");
          return {
            day: job.date,
            type,
            expectedUsd: estimate.expectedUsd,
            maxUsd: estimate.maxUsd,
            unavailable: estimate.unavailable,
            source: "queued",
          };
        }),
    ];
    const projectedDaily = [];
    const futureByDay = groupBy(future, (row) => row.day);
    let running = 0;
    const capLeft = Math.max(
      0,
      (limits.capUsd ?? 0) - (totals.spentUsd || 0) - (totals.reservedUsd || 0),
    );
    let exhaustsOn = null;
    for (let day = today; day <= horizonTo; day = addDays(day, 1)) {
      const list = futureByDay.get(day) || [];
      const expectedUsd = usd(list.reduce((s, r) => s + r.expectedUsd, 0));
      running = usd(running + expectedUsd);
      if (!exhaustsOn && running > capLeft + 1e-9) exhaustsOn = day;
      projectedDaily.push({
        day,
        expectedUsd,
        maxUsd: usd(list.reduce((s, r) => s + r.maxUsd, 0)),
        items: list.length,
        cumulativeUsd: running,
      });
    }
    const futureByType = [...groupBy(future, (row) => row.type).entries()]
      .map(([type, list]) => ({
        type,
        items: list.length,
        expectedUsd: usd(list.reduce((s, r) => s + r.expectedUsd, 0)),
        maxUsd: usd(list.reduce((s, r) => s + r.maxUsd, 0)),
      }))
      .sort((a, b) => b.expectedUsd - a.expectedUsd);
    const projectedTotal = usd(future.reduce((s, r) => s + r.expectedUsd, 0));
    const projectedMax = usd(future.reduce((s, r) => s + r.maxUsd, 0));
    const restOfMonth = usd(
      future
        .filter((row) => row.day <= month.to)
        .reduce((s, r) => s + r.expectedUsd, 0),
    );
    const restOfWeek = usd(
      future
        .filter((row) => row.day <= week.to)
        .reduce((s, r) => s + r.expectedUsd, 0),
    );

    const periods = {
      today: sum(within(today, today)),
      week: { ...week, ...sum(within(week.from, week.to)) },
      month: { ...month, ...sum(within(month.from, month.to)) },
      range: { from: rangeFrom, to: rangeTo, ...sum(inRange) },
    };
    const usedToday = totals.day === today ? totals.dayCount || 0 : 0;
    const limit = (id, label, limitUsd, usedUsd, projectedUsd) =>
      typeof limitUsd === "number"
        ? {
            id,
            label,
            limitUsd,
            usedUsd: usd(usedUsd),
            percent:
              limitUsd > 0 ? Math.round((usedUsd / limitUsd) * 1000) / 10 : 100,
            projectedUsd: usd(projectedUsd),
            projectedPercent:
              limitUsd > 0
                ? Math.round((projectedUsd / limitUsd) * 1000) / 10
                : 100,
          }
        : null;
    const capUsed = (totals.spentUsd || 0) + (totals.reservedUsd || 0);
    const limitRows = [
      limit(
        "cap",
        "Spending cap (prepaid credit)",
        limits.capUsd,
        capUsed,
        capUsed + projectedTotal,
      ),
      limit(
        "monthly",
        "This month",
        limits.monthlyUsd,
        periods.month.spentUsd + periods.month.reservedUsd,
        periods.month.spentUsd + periods.month.reservedUsd + restOfMonth,
      ),
      limit(
        "weekly",
        "This week",
        limits.weeklyUsd,
        periods.week.spentUsd + periods.week.reservedUsd,
        periods.week.spentUsd + periods.week.reservedUsd + restOfWeek,
      ),
    ].filter(Boolean);

    const alerts = [];
    for (const row of limitRows) {
      if (row.percent >= 95)
        alerts.push({
          level: "critical",
          code: `${row.id.toUpperCase()}_95`,
          message: `${row.label}: ${row.percent}% used ($${row.usedUsd.toFixed(2)} of $${row.limitUsd})`,
        });
      else if (row.percent >= 80)
        alerts.push({
          level: "warning",
          code: `${row.id.toUpperCase()}_80`,
          message: `${row.label}: ${row.percent}% used ($${row.usedUsd.toFixed(2)} of $${row.limitUsd})`,
        });
      if (row.projectedPercent > 100 && row.percent < 100)
        alerts.push({
          level: "warning",
          code: `${row.id.toUpperCase()}_PROJECTED`,
          message: `${row.label}: planned pictures would pass the limit (about $${row.projectedUsd.toFixed(2)} of $${row.limitUsd})`,
        });
    }
    if (exhaustsOn)
      alerts.push({
        level: "critical",
        code: "CAP_EXHAUSTS",
        message: `At the planned rate the spending cap runs out on ${exhaustsOn}; paid pictures after that are refused (posts with pictures already made still publish)`,
      });
    if (typeof limits.dailyLimit === "number" && usedToday >= limits.dailyLimit)
      alerts.push({
        level: "warning",
        code: "DAILY_COUNT",
        message: `Today's picture limit is used (${usedToday} of ${limits.dailyLimit})`,
      });
    const uncertain = rows.filter((row) => row.status === "uncertain").length;
    if (uncertain)
      alerts.push({
        level: "warning",
        code: "UNCERTAIN",
        message: `${uncertain} picture request(s) may have been billed; resolve them in Settings → Image generation`,
      });

    return {
      currency: "USD",
      // No exchange rate source is configured, so no INR figure is shown.
      inr: null,
      inrNote: "No reliable exchange rate is configured; amounts stay in USD",
      today,
      provider: {
        id: "openai",
        enabled: Boolean(gen.openai?.enabled && gen.provider === "openai"),
        model: gen.openai?.model || null,
        quality: gen.openai?.quality || null,
      },
      totals: {
        totalUsd: limits.totalUsd ?? null,
        capUsd: limits.capUsd ?? null,
        spentUsd: usd(totals.spentUsd),
        reservedUsd: usd(totals.reservedUsd),
        remainingUsd: usd(capLeft),
        dailyLimit: limits.dailyLimit ?? null,
        usedToday,
        weeklyUsd: limits.weeklyUsd ?? null,
        monthlyUsd: limits.monthlyUsd ?? null,
      },
      periods,
      limits: limitRows,
      daily,
      byPurpose: breakdown((row) => row.purpose || "other"),
      byModel: breakdown((row) => row.model || "unknown"),
      byProvider: breakdown((row) => row.provider || "unknown"),
      forecast: {
        from: today,
        to: horizonTo,
        days: horizon,
        expectedUsd: projectedTotal,
        maxUsd: projectedMax,
        items: future.length,
        byType: futureByType,
        daily: projectedDaily,
        exhaustsOn,
        monthEndUsd: usd(
          periods.month.spentUsd + periods.month.reservedUsd + restOfMonth,
        ),
        remainingAfterUsd: usd(capLeft - projectedTotal),
      },
      // Costs the application does not record: never shown as zero.
      notTracked: [
        {
          provider: "anthropic",
          label: "Claude (writing, creative direction, picture checks)",
          reason: "Token usage is not stored per job",
        },
        {
          provider: "gemini",
          label: "Gemini pictures",
          reason: "Not priced by the application",
        },
        {
          provider: "aureon",
          label: "Audio library and video rendering",
          reason: "Run on Aquakart's own server; no per-use charge is recorded",
        },
      ],
      alerts,
    };
  };

  // ------------------------------------------------------------- actions

  // Which occurrence a (date, slot) names, as the dispatcher would plan it.
  const occurrenceOf = (settings, date, slot) => {
    const found = projectOccurrences(settings, {
      from: date,
      to: date,
      now: clock(),
    }).find((o) => o.slot === slot);
    if (!found)
      throw new BoardError(
        "NOT_PLANNED",
        "Nothing is planned for that slot and date any more (it may have passed or been switched off). Refresh the calendar.",
        404,
      );
    return found;
  };

  const actorNote = (text, actor) =>
    `${text}${actor ? ` by ${String(actor).slice(0, 80)}` : ""} (calendar)`;

  const untouchedJob = (job, now) =>
    job.status === "planned" &&
    !job.startedAt &&
    !(job.lockUntil && new Date(job.lockUntil) > now);

  return {
    async items(query = {}) {
      const settings = await settingsOf();
      const today = localDate(clock(), settings.timezone);
      const from = query.from || today;
      const to = query.to || addDays(from, 6);
      checkRange(from, to);
      const filters = parseFilters(query);
      const all = (await collect(settings, from, to)).sort(byTime);
      const matched = all.filter((item) => matchesFilters(item, filters));
      const limit = Math.min(
        Math.max(1, Number(query.limit) || MAX_ITEMS),
        MAX_ITEMS,
      );
      const offset = Math.max(0, Number(query.offset) || 0);
      const countBy = (field) =>
        matched.reduce((acc, item) => {
          acc[item[field]] = (acc[item[field]] || 0) + 1;
          return acc;
        }, {});
      return {
        from,
        to,
        timezone: settings.timezone,
        enabled: settings.enabled,
        total: matched.length,
        offset,
        items: matched.slice(offset, offset + limit),
        counts: {
          stage: countBy("stage"),
          type: countBy("type"),
          certainty: countBy("certainty"),
        },
        festivals: (settings.festivals?.list || [])
          .flatMap((f) =>
            festivalDates(f, from, to).map((date) => ({
              name: f.name,
              date,
              category: f.category || "custom",
              enabled: Boolean(f.enabled && settings.festivals.enabled),
            })),
          )
          .sort((a, b) => a.date.localeCompare(b.date)),
        projectedNote:
          "Projected items come from the schedule in Settings; nothing is made or paid for until their time comes.",
        generatedAt: new Date(clock()).toISOString(),
      };
    },

    async overview() {
      const settings = await settingsOf();
      const now = clock();
      const today = localDate(now, settings.timezone);
      const [
        todayItems,
        running,
        scheduled,
        awaiting,
        failed,
        counts,
        festivals,
        budget,
      ] = await Promise.all([
        collect(settings, today, today),
        sources.jobsByStatus(RUNNABLE, { startedOnly: true }),
        sources.postsWhere("scheduled", { now: new Date(now), limit: 20 }),
        sources.postsWhere("awaiting", { now: new Date(now), limit: 10 }),
        Promise.all([
          sources.jobsByStatus(
            [
              "missed",
              "failed:plan",
              "failed:write",
              "failed:image",
              "failed:brand",
              "failed:validate",
              "failed:draft",
            ],
            {
              since: new Date(now - 7 * 24 * 60 * 60 * 1000),
            },
          ),
          sources.postsWhere("failed", { now: new Date(now), limit: 20 }),
        ]),
        sources.counts(),
        festivalsAhead(settings, 60),
        budgetSummary({ from: addDays(today, -6), to: today, horizonDays: 30 }),
      ]);
      const tz = settings.timezone;
      const asJob = (job) => jobItem(job, { settings, now });
      const asPost = (post) => postItem(post, { timezone: tz });
      return {
        today,
        timezone: tz,
        enabled: settings.enabled,
        todayItems: todayItems.sort(byTime),
        running: [...running.map(asJob)],
        upcomingPublishing: scheduled.map(asPost),
        awaitingApproval: {
          posts: counts.postDrafts,
          blogs: counts.blogDrafts,
          items: awaiting.map(asPost),
        },
        failed: [...failed[0].map(asJob), ...failed[1].map(asPost)].sort(
          (a, b) => String(b.at).localeCompare(String(a.at)),
        ),
        festivals,
        budget: {
          totals: budget.totals,
          limits: budget.limits,
          periods: {
            today: budget.periods.today,
            week: budget.periods.week,
            month: budget.periods.month,
          },
          forecast: {
            days: budget.forecast.days,
            expectedUsd: budget.forecast.expectedUsd,
            maxUsd: budget.forecast.maxUsd,
            monthEndUsd: budget.forecast.monthEndUsd,
            exhaustsOn: budget.forecast.exhaustsOn,
          },
          alerts: budget.alerts,
        },
        generatedAt: new Date(now).toISOString(),
      };
    },

    budget: budgetSummary,

    // assumeEnabled: what the schedule would cost if automation were
    // switched on (shown before the CRM switches it on). Nothing is saved.
    async forecast(query = {}) {
      const stored = await settingsOf();
      const settings =
        query.assumeEnabled === "1" || query.assumeEnabled === true
          ? { ...stored, enabled: true }
          : stored;
      const today = localDate(clock(), settings.timezone);
      const days = Number(query.days) || null;
      const from = query.from || today;
      const to = query.to || addDays(from, (days || 30) - 1);
      checkRange(from, to, MAX_FORECAST_DAYS);
      const pending = await sources.jobs({ fromDate: from, toDate: to });
      const occurrences = projectOccurrences(settings, {
        from,
        to,
        now: clock(),
        existingKeys: new Set(pending.map((job) => job.key)),
      });
      const bucket = (list) =>
        list.reduce((acc, item) => {
          acc[item] = (acc[item] || 0) + 1;
          return acc;
        }, {});
      return {
        from,
        to,
        projected: {
          count: occurrences.length,
          byType: bucket(occurrences.map((o) => o.type)),
          expectedUsd: usd(
            occurrences.reduce((s, o) => s + o.cost.expectedUsd, 0),
          ),
          maxUsd: usd(occurrences.reduce((s, o) => s + o.cost.maxUsd, 0)),
        },
        jobs: {
          count: pending.length,
          byCertainty: bucket(
            pending.map((job) =>
              RUNNABLE.includes(job.status)
                ? job.status === "planned" && !job.startedAt
                  ? "confirmed"
                  : "queued"
                : job.status === "drafted"
                  ? "pending_approval"
                  : "done",
            ),
          ),
        },
      };
    },

    async history(query = {}) {
      const settings = await settingsOf();
      const limit = Math.min(Math.max(1, Number(query.limit) || 25), 100);
      const page = Math.max(1, Number(query.page) || 1);
      const filters = parseFilters(query);
      const { jobs, posts, outputs } = await sources.history({
        limit: limit * page + limit,
      });
      const outputsByJob = new Map();
      for (const row of outputs || []) {
        const id = String(row.job);
        if (!outputsByJob.has(id)) outputsByJob.set(id, {});
        outputsByJob.get(id)[row.stage] = row.data || {};
      }
      const ledgerRows = jobs.length
        ? await sources.ledgerByJobs(jobs.map((job) => job.key))
        : [];
      const ledgerByJob = groupBy(ledgerRows, (row) => row.jobKey);
      const items = [
        ...jobs.map((job) => ({
          ...jobItem(job, {
            outputs: outputsByJob.get(String(job._id)) || {},
            ledger: ledgerCost(ledgerByJob.get(job.key)),
            settings,
            now: clock(),
          }),
          finishedAt: job.finishedAt
            ? new Date(job.finishedAt).toISOString()
            : null,
          history: (job.history || []).slice(-HISTORY_SHOWN).map((h) => ({
            status: h.status,
            note: h.note || null,
            at: h.at ? new Date(h.at).toISOString() : null,
          })),
        })),
        ...posts.map((post) => ({
          ...postItem(post, { timezone: settings.timezone }),
          finishedAt: new Date(
            post.publishedAt || post.updatedAt || post.createdAt,
          ).toISOString(),
          history: (post.history || []).slice(-HISTORY_SHOWN).map((h) => ({
            status: h.status,
            note: h.note || null,
            at: h.at ? new Date(h.at).toISOString() : null,
          })),
        })),
      ]
        .filter((item) => matchesFilters(item, filters))
        .sort((a, b) =>
          String(b.finishedAt).localeCompare(String(a.finishedAt)),
        );
      const start = (page - 1) * limit;
      return {
        page,
        limit,
        items: items.slice(start, start + limit),
        hasMore: items.length > start + limit,
      };
    },

    festivals: async (query = {}) =>
      festivalsAhead(
        await settingsOf(),
        Math.min(Math.max(1, Number(query.days) || 120), MAX_FORECAST_DAYS),
      ),

    // Skip ONE occurrence: an existing untouched job is set to skipped; a
    // projected one gets its job row now, already skipped, so the
    // dispatcher (which only inserts missing keys) never makes it. Nothing
    // is generated, paid for or published.
    async skipOccurrence({ date, slot, actor } = {}) {
      if (!DATE.test(String(date || "")) || !slot)
        throw new BoardError("INVALID_OCCURRENCE", "date and slot are needed");
      const settings = await settingsOf();
      const now = new Date(clock());
      const key = jobKey(date, slot);
      const existing = await sources.findJob(key);
      if (existing) {
        if (existing.status === "skipped") return { key, status: "skipped" };
        if (!untouchedJob(existing, now))
          throw new BoardError(
            "JOB_STARTED",
            `This job is already "${existing.status}". Use Skip on the job (blog slots) or reject the post instead.`,
            409,
          );
        const result = await sources.updateJob(
          { _id: existing._id, status: "planned", startedAt: null },
          {
            $set: { status: "skipped", finishedAt: now, nextAttemptAt: null },
            $push: {
              history: {
                $each: [
                  {
                    status: "skipped",
                    from: "planned",
                    at: now,
                    note: actorNote("skipped", actor),
                  },
                ],
                $slice: -50,
              },
            },
          },
        );
        if (!result?.modifiedCount)
          throw new BoardError(
            "JOB_CHANGED",
            "The job changed meanwhile. Refresh and try again.",
            409,
          );
        return { key, status: "skipped" };
      }
      const occurrence = occurrenceOf(settings, date, slot);
      await sources.insertJob({
        key,
        channel: occurrence.channel,
        kind: occurrence.channel === "blog" ? "slot" : "social",
        date,
        slot,
        timezone: settings.timezone,
        prepareAt: new Date(occurrence.generateAt),
        draftBy: new Date(occurrence.deadlineAt),
        status: "skipped",
        finishedAt: now,
        ...(occurrence.festival
          ? { festival: { name: occurrence.festival, date } }
          : {}),
        history: [
          {
            status: "skipped",
            from: null,
            at: now,
            note: actorNote("skipped before it was made", actor),
          },
        ],
      });
      return { key, status: "skipped" };
    },

    // Undo a calendar skip of an occurrence that never started: the row is
    // removed and the occurrence is planned again by the dispatcher like any
    // other. A skipped job that had started is resumed with the existing
    // Retry action instead.
    async restoreOccurrence({ date, slot } = {}) {
      const key = jobKey(String(date || ""), String(slot || ""));
      const job = await sources.findJob(key);
      if (!job)
        throw new BoardError("JOB_NOT_FOUND", "Nothing to restore", 404);
      if (job.status !== "skipped" || job.startedAt)
        throw new BoardError(
          "NOT_RESTORABLE",
          "Only a skipped occurrence that never started can be restored here; use Retry on the job.",
          409,
        );
      const now = new Date(clock());
      if (new Date(job.draftBy) <= now)
        throw new BoardError(
          "TOO_LATE",
          "Its deadline has passed; it can't be planned again.",
          409,
        );
      const result = await sources.deleteJob({
        _id: job._id,
        status: "skipped",
        startedAt: null,
      });
      if (!result?.deletedCount)
        throw new BoardError("JOB_CHANGED", "Refresh and try again.", 409);
      return { key, status: "restored" };
    },

    // Move ONE blog slot occurrence (prepare / draft-by times). The job row
    // is pinned so later slot-setting changes don't move it back; every
    // other day keeps following Settings → Slots ("all future").
    async moveOccurrence({ date, slot, prepareAt, draftBy, actor } = {}) {
      if (!DATE.test(String(date || "")) || !slot)
        throw new BoardError("INVALID_OCCURRENCE", "date and slot are needed");
      if (
        !TIME.test(String(prepareAt || "")) ||
        !TIME.test(String(draftBy || ""))
      )
        throw new BoardError("INVALID_TIME", "Use HH:MM (24-hour) times");
      if (prepareAt >= draftBy)
        throw new BoardError(
          "INVALID_TIME",
          "The draft deadline must be after the start time",
        );
      const settings = await settingsOf();
      if (!(settings.slots || []).some((s) => s.name === slot))
        throw new BoardError(
          "NOT_A_BLOG_SLOT",
          "Only blog slots can be moved; Instagram posts follow their blog and festivals are set in Settings",
          409,
        );
      const tz = settings.timezone;
      const now = new Date(clock());
      const times = {
        prepareAt: slotInstant(date, prepareAt, tz),
        draftBy: slotInstant(date, draftBy, tz),
      };
      if (times.draftBy <= now)
        throw new BoardError("TOO_LATE", "That time has already passed", 409);
      const key = jobKey(date, slot);
      const note = actorNote(`moved to ${prepareAt}–${draftBy}`, actor);
      const existing = await sources.findJob(key);
      if (existing) {
        if (!untouchedJob(existing, now))
          throw new BoardError(
            "JOB_STARTED",
            `This job is already "${existing.status}"; its times can't change.`,
            409,
          );
        const result = await sources.updateJob(
          { _id: existing._id, status: "planned", startedAt: null },
          {
            $set: { ...times, timesPinned: true },
            $push: {
              history: {
                $each: [{ status: "planned", from: "planned", at: now, note }],
                $slice: -50,
              },
            },
          },
        );
        if (!result?.modifiedCount)
          throw new BoardError("JOB_CHANGED", "Refresh and try again.", 409);
        return { key, ...times, pinned: true };
      }
      occurrenceOf(settings, date, slot);
      await sources.insertJob({
        key,
        channel: "blog",
        kind: "slot",
        date,
        slot,
        timezone: tz,
        ...times,
        timesPinned: true,
        status: "planned",
        history: [{ status: "planned", at: now, note }],
      });
      return { key, ...times, pinned: true };
    },
  };
};
