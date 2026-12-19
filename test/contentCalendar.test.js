import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  validateSettings,
} from "../src/content/settings.js";
import {
  estimateFor,
  festivalDates,
  jobStage,
  postStage,
  projectOccurrences,
} from "../src/content/calendar/forecast.js";
import { createContentCalendar } from "../src/content/calendar/service.js";
import { createContentDispatcher } from "../src/content/dispatcher.js";
import { createImageService } from "../src/content/images/service.js";
import { createMemoryImageStore } from "../src/content/images/store.js";
import { monthEnd, slotInstant, weekStart } from "../src/content/lib/time.js";
import { createMemoryStore } from "./support/contentQueueFakes.js";
import { fakeUploader } from "./support/contentBlogFakes.js";

// Content Calendar: projections from the schedule, merging with real jobs
// and posts without duplicates, occurrence actions that write the real
// queue, budget summaries and the weekly/monthly limits. Everything runs on
// in-memory records; no provider is called and nothing is published.

const TZ = "Asia/Kolkata";
// 2026-12-19 06:30 UTC = 12:00 IST.
const NOW = Date.parse("2026-12-19T06:30:00Z");

const settingsWith = (patch = {}) =>
  validateSettings(
    mergeSettings(structuredClone(DEFAULT_SETTINGS), {
      enabled: true,
      ...patch,
    }),
  );
const OPENAI_ON = { imageGeneration: { openai: { enabled: true } } };

// In-memory sources for the calendar service.
const memorySources = ({
  jobs = [],
  posts = [],
  blogs = [],
  ledger = [],
  outputs = [],
  budget = {},
} = {}) => {
  const state = { jobs, posts, blogs, ledger, outputs };
  let id = 1000;
  return {
    state,
    jobs: async ({ fromDate, toDate }) =>
      state.jobs.filter((j) => j.date >= fromDate && j.date <= toDate),
    jobsByStatus: async (statuses, { startedOnly } = {}) =>
      state.jobs.filter(
        (j) => statuses.includes(j.status) && (!startedOnly || j.startedAt),
      ),
    jobOutputs: async (ids) =>
      state.outputs.filter((o) => ids.map(String).includes(String(o.job))),
    posts: async ({ fromAt, toAt }) =>
      state.posts.filter((p) =>
        [
          p.publishSchedule?.at,
          p.publishedAt,
          p.scheduledFor,
          p.createdAt,
        ].some((v) => v && new Date(v) >= fromAt && new Date(v) < toAt),
      ),
    postsWhere: async (kind) =>
      kind === "awaiting"
        ? state.posts.filter((p) => p.status === "draft")
        : [],
    blogs: async ({ fromAt, toAt }) =>
      state.blogs.filter((b) => {
        const at = new Date(b.publishedAt || b.createdAt);
        return at >= fromAt && at < toAt;
      }),
    ledger: async ({ fromDay, toDay }) =>
      state.ledger.filter((r) => r.day >= fromDay && r.day <= toDay),
    ledgerByJobs: async (keys) =>
      state.ledger.filter((r) => keys.includes(r.jobKey)),
    imageBudget: async () => ({
      spentUsd: 0,
      reservedUsd: 0,
      day: "",
      dayCount: 0,
      ...budget,
    }),
    counts: async () => ({
      blogDrafts: state.blogs.filter((b) => b.status === "draft").length,
      postDrafts: state.posts.filter((p) => p.status === "draft").length,
    }),
    history: async () => ({
      jobs: state.jobs.filter(
        (j) =>
          ["drafted", "skipped", "missed"].includes(j.status) ||
          j.status.startsWith("failed:"),
      ),
      posts: state.posts.filter((p) => p.status === "published"),
      outputs: state.outputs,
    }),
    findJob: async (key) => state.jobs.find((j) => j.key === key) || null,
    insertJob: async (doc) => {
      if (state.jobs.some((j) => j.key === doc.key))
        throw Object.assign(new Error("dup"), {
          code: "JOB_CHANGED",
          status: 409,
        });
      state.jobs.push({ _id: `j${(id += 1)}`, startedAt: null, ...doc });
    },
    updateJob: async (filter, update) => {
      const job = state.jobs.find(
        (j) =>
          j._id === filter._id &&
          (!filter.status || j.status === filter.status) &&
          (filter.startedAt !== null || !j.startedAt),
      );
      if (!job) return { modifiedCount: 0 };
      Object.assign(job, update.$set);
      job.history = [
        ...(job.history || []),
        ...(update.$push?.history?.$each || []),
      ];
      return { modifiedCount: 1 };
    },
    deleteJob: async (filter) => {
      const index = state.jobs.findIndex(
        (j) => j._id === filter._id && j.status === filter.status,
      );
      if (index < 0) return { deletedCount: 0 };
      state.jobs.splice(index, 1);
      return { deletedCount: 1 };
    },
  };
};

const calendarWith = (settings, data) => {
  const sources = memorySources(data);
  const calendar = createContentCalendar({
    sources,
    settingsService: { getContentSettings: async () => settings },
    clock: () => NOW,
  });
  return { calendar, sources };
};

// --- forecast ----------------------------------------------------------------

test("projections follow the slots, skip passed deadlines and leave out jobs that exist", () => {
  const settings = settingsWith();
  const items = projectOccurrences(settings, {
    from: "2026-12-19",
    to: "2026-12-20",
    now: NOW,
  });
  const blogs = items.filter((i) => i.type === "blog");
  // Today 12:00 IST: morning (08:00) and afternoon (12:00) deadlines passed.
  assert.deepEqual(
    blogs.map((i) => i.key),
    [
      "2026-12-19:evening",
      "2026-12-20:morning",
      "2026-12-20:afternoon",
      "2026-12-20:evening",
    ],
  );
  // Each blog slot has its Instagram post (Reel by default).
  const reel = items.find((i) => i.key === "2026-12-20:ig-morning");
  assert.equal(reel.type, "instagram_reel");
  assert.equal(
    reel.publishAt,
    slotInstant("2026-12-20", "09:30", TZ).toISOString(),
  );
  assert.equal(reel.publishBasis, "suggested");
  assert.equal(reel.slides, 2);

  const without = projectOccurrences(settings, {
    from: "2026-12-19",
    to: "2026-12-20",
    now: NOW,
    existingKeys: new Set(["2026-12-20:morning"]),
  });
  assert.equal(
    without.some((i) => i.key === "2026-12-20:morning"),
    false,
  );
  assert.equal(without.length, items.length - 1);

  // Automation off: nothing is projected.
  assert.deepEqual(
    projectOccurrences(settingsWith({ enabled: false }), {
      from: "2026-12-19",
      to: "2026-12-25",
      now: NOW,
    }),
    [],
  );
});

test("festivals: fixed dates repeat yearly, lunar (once) ones never do, 29 Feb only in leap years", () => {
  assert.deepEqual(
    festivalDates(
      { date: "2026-01-26", recurrence: "fixed" },
      "2026-12-01",
      "2028-02-01",
    ),
    ["2027-01-26", "2028-01-26"],
  );
  assert.deepEqual(
    festivalDates({ date: "2027-10-29" }, "2026-12-01", "2028-12-31"),
    ["2027-10-29"],
  );
  assert.deepEqual(
    festivalDates(
      { date: "2024-02-29", recurrence: "fixed" },
      "2025-01-01",
      "2028-12-31",
    ),
    ["2028-02-29"],
  );
  const settings = settingsWith({
    festivals: {
      list: [
        {
          name: "Christmas",
          date: "2026-12-25",
          enabled: true,
          recurrence: "fixed",
          category: "religious",
          leadDays: 3,
          postAt: "07:30",
        },
        {
          name: "Telangana Formation Day",
          date: "2027-06-02",
          enabled: false,
          category: "telangana",
        },
      ],
    },
  });
  const xmas = projectOccurrences(settings, {
    from: "2026-12-19",
    to: "2027-12-31",
    now: NOW,
  }).filter((i) => i.type === "festival");
  assert.deepEqual(
    xmas.map((i) => i.date),
    ["2026-12-25", "2027-12-25"],
  );
  assert.equal(
    xmas[0].generateAt,
    slotInstant("2026-12-22", "00:00", TZ).toISOString(),
  );
  assert.equal(
    xmas[0].publishAt,
    slotInstant("2026-12-25", "07:30", TZ).toISOString(),
  );
  assert.equal(xmas[0].category, "religious");
});

test("cost estimates: paid pictures only when OpenAI is on; unknown parts are never zero", () => {
  const off = estimateFor(settingsWith(), "social");
  assert.equal(off.expectedUsd, 0);
  assert.ok(off.unavailable.includes("anthropic"));
  assert.equal(off.lines.find((l) => l.provider === "openai").basis, "blocked");

  const on = settingsWith(OPENAI_ON);
  const blog = estimateFor(on, "blog");
  assert.ok(blog.expectedUsd > 0);
  const social = estimateFor(on, "social");
  // Max covers a second try after a rejected picture and a photo for slide 2.
  assert.ok(social.maxUsd > social.expectedUsd * 2);
  assert.ok(social.unavailable.includes("ffmpeg"));
  const reuse = estimateFor(
    settingsWith({
      ...OPENAI_ON,
      instagram: { imageSource: "blog_illustration" },
    }),
    "social",
  );
  assert.equal(reuse.expectedUsd, 0);
  assert.equal(reuse.lines.find((l) => l.provider === "reuse").basis, "none");
});

test("pipeline labels map existing statuses", () => {
  assert.equal(
    jobStage({ status: "planned", prepareAt: NOW + 1000 }, NOW),
    "scheduled",
  );
  assert.equal(
    jobStage({ status: "planned", prepareAt: NOW - 1000 }, NOW),
    "generating",
  );
  assert.equal(jobStage({ status: "image_branded" }, NOW), "validating");
  assert.equal(jobStage({ status: "drafted" }, NOW), "awaiting_approval");
  assert.equal(jobStage({ status: "failed:image" }, NOW), "failed");
  assert.equal(jobStage({ status: "skipped" }, NOW), "cancelled");
  assert.equal(
    postStage({
      status: "draft",
      format: "reel",
      reel: { render: { status: "rendering" } },
    }),
    "rendering",
  );
  assert.equal(
    postStage({ status: "approved", publishSchedule: { state: "scheduled" } }),
    "approved",
  );
  assert.equal(
    postStage({ status: "approved", publishSchedule: { state: "failed" } }),
    "failed",
  );
  assert.equal(postStage({ status: "published" }), "published");
  assert.equal(postStage({ status: "rejected" }), "cancelled");
});

// --- calendar items ------------------------------------------------------------

const job = (fields) => ({
  _id: `id-${fields.key}`,
  timezone: TZ,
  kind: "slot",
  channel: "blog",
  status: "planned",
  attempts: 0,
  startedAt: null,
  history: [],
  ...fields,
});

test("items: a projection becomes the real job, a job's post shows once, filters and search apply", async () => {
  const settings = settingsWith();
  const igJob = job({
    key: "2026-12-19:ig-morning",
    date: "2026-12-19",
    slot: "ig-morning",
    kind: "social",
    channel: "instagram_square",
    status: "drafted",
    prepareAt: new Date("2026-12-19T02:30:00Z"),
    draftBy: new Date("2026-12-19T14:30:00Z"),
  });
  const blogJob = job({
    key: "2026-12-20:morning",
    date: "2026-12-20",
    slot: "morning",
    prepareAt: slotInstant("2026-12-20", "05:00", TZ),
    draftBy: slotInstant("2026-12-20", "08:00", TZ),
  });
  const post = {
    _id: "post1",
    title: "Hard water at home",
    status: "draft",
    format: "reel",
    platforms: ["instagram"],
    createdAt: new Date("2026-12-19T03:00:00Z"),
    scheduledFor: new Date("2026-12-19T04:00:00Z"),
    reel: { config: { mode: "slides", slides: [{}, {}], audioMode: "auto" } },
  };
  const manual = {
    _id: "b1",
    title: "Our new showroom",
    status: "published",
    generatedBy: "staff",
    createdAt: new Date("2026-12-19T05:00:00Z"),
    publishedAt: new Date("2026-12-19T05:00:00Z"),
  };
  const { calendar } = calendarWith(settings, {
    jobs: [igJob, blogJob],
    posts: [post],
    blogs: [manual],
    outputs: [{ job: igJob._id, stage: "draft", data: { postId: "post1" } }],
    ledger: [
      {
        jobKey: igJob.key,
        day: "2026-12-19",
        status: "succeeded",
        costSource: "usage",
        costUsd: 0.05,
        estimatedUsd: 0.07,
        provider: "openai",
      },
    ],
  });
  const result = await calendar.items({ from: "2026-12-19", to: "2026-12-20" });
  const ids = result.items.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, "no duplicates");
  assert.ok(ids.includes("post:post1"));
  assert.ok(
    !ids.includes("job:2026-12-19:ig-morning"),
    "the post stands for its job",
  );
  assert.ok(ids.includes("job:2026-12-20:morning"));
  assert.ok(!ids.includes("projected:2026-12-20:morning"));
  assert.ok(ids.includes("blog:b1"));

  const postView = result.items.find((i) => i.id === "post:post1");
  assert.equal(postView.stage, "awaiting_approval");
  assert.equal(postView.certainty, "pending_approval");
  assert.equal(postView.slides, 2);
  assert.equal(postView.cost.actualUsd, 0.05);
  assert.equal(postView.refs.jobKey, "2026-12-19:ig-morning");

  const confirmed = result.items.find((i) => i.id === "job:2026-12-20:morning");
  assert.equal(confirmed.certainty, "confirmed");
  assert.equal(confirmed.cost.basis, "estimate");

  const projectedOnly = await calendar.items({
    from: "2026-12-19",
    to: "2026-12-20",
    source: "projected",
  });
  assert.ok(projectedOnly.items.every((i) => i.source === "projected"));
  const manualOnly = await calendar.items({
    from: "2026-12-19",
    to: "2026-12-20",
    types: "manual_blog",
  });
  assert.deepEqual(
    manualOnly.items.map((i) => i.id),
    ["blog:b1"],
  );
  const search = await calendar.items({
    from: "2026-12-19",
    to: "2026-12-20",
    q: "hard water",
  });
  assert.deepEqual(
    search.items.map((i) => i.id),
    ["post:post1"],
  );

  await assert.rejects(
    calendar.items({ from: "2026-12-01", to: "2027-06-01" }),
    (e) => e.code === "RANGE_TOO_LONG",
  );
  await assert.rejects(
    calendar.items({ from: "2026-12-19", to: "2026-12-20", stages: "bogus" }),
    (e) => e.code === "INVALID_FILTER",
  );
});

// --- occurrence actions -----------------------------------------------------------

test("skip one projected occurrence writes a skipped job; restore removes it; nothing else changes", async () => {
  const settings = settingsWith();
  const { calendar, sources } = calendarWith(settings, {});
  await calendar.skipOccurrence({
    date: "2026-12-22",
    slot: "afternoon",
    actor: "Asha",
  });
  const row = sources.state.jobs.find((j) => j.key === "2026-12-22:afternoon");
  assert.equal(row.status, "skipped");
  assert.equal(row.channel, "blog");
  assert.match(row.history[0].note, /Asha.*calendar/);

  const view = await calendar.items({ from: "2026-12-22", to: "2026-12-22" });
  const entry = view.items.find(
    (i) => i.refs.jobKey === "2026-12-22:afternoon",
  );
  assert.equal(entry.source, "job");
  assert.equal(entry.stage, "cancelled");
  assert.equal(
    view.items.filter((i) => i.refs.jobKey === "2026-12-22:afternoon").length,
    1,
  );

  await calendar.restoreOccurrence({ date: "2026-12-22", slot: "afternoon" });
  assert.equal(sources.state.jobs.length, 0);

  // Festival occurrences can be skipped for one year.
  const fest = settingsWith({
    festivals: {
      list: [{ name: "Christmas", date: "2026-12-25", enabled: true }],
    },
  });
  const second = calendarWith(fest, {});
  await second.calendar.skipOccurrence({
    date: "2026-12-25",
    slot: "fest-christmas",
  });
  const festJob = second.sources.state.jobs[0];
  assert.equal(festJob.channel, "instagram_festival");
  assert.equal(festJob.festival.name, "Christmas");

  await assert.rejects(
    calendar.skipOccurrence({ date: "2026-12-22", slot: "brunch" }),
    (e) => e.code === "NOT_PLANNED",
  );
});

test("a skipped calendar occurrence is not planned again by the dispatcher", async () => {
  const store = createMemoryStore();
  const settings = settingsWith();
  // Tomorrow's afternoon slot skipped from the calendar before it existed.
  const { calendar, sources } = calendarWith(settings, {});
  await calendar.skipOccurrence({ date: "2026-12-20", slot: "afternoon" });
  const skipped = sources.state.jobs[0];
  await store.ensureSlotJob({ ...skipped, status: undefined }, new Date(NOW));
  const inserted = store.jobs.find((j) => j.key === skipped.key);
  Object.assign(inserted, { status: "skipped" });
  const dispatcher = createContentDispatcher({
    store,
    settingsService: { getContentSettings: async () => settings },
    clock: () => NOW,
    log: { log() {}, error() {} },
  });
  await dispatcher.syncSlots(settings, new Date(NOW));
  const rows = store.jobs.filter((j) => j.key === "2026-12-20:afternoon");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "skipped");
});

test("move one blog slot: the job is pinned and slot changes no longer move it", async () => {
  const settings = settingsWith();
  const { calendar, sources } = calendarWith(settings, {});
  const moved = await calendar.moveOccurrence({
    date: "2026-12-21",
    slot: "morning",
    prepareAt: "06:15",
    draftBy: "09:45",
  });
  assert.equal(moved.pinned, true);
  const row = sources.state.jobs[0];
  assert.equal(
    row.prepareAt.toISOString(),
    slotInstant("2026-12-21", "06:15", TZ).toISOString(),
  );
  assert.equal(row.timesPinned, true);

  // The dispatcher's "untouched" rules skip pinned jobs.
  const store = createMemoryStore();
  await store.ensureSlotJob({ ...row }, new Date(NOW));
  store.jobs[0].timesPinned = true;
  const changed = await store.rescheduleUntouched(
    row.key,
    { prepareAt: new Date(0), draftBy: new Date(1), timezone: TZ },
    new Date(NOW),
  );
  assert.equal(changed, 0);
  const removed = await store.removeUntouched(
    { fromDate: "2026-12-19", keepKeys: [] },
    new Date(NOW),
  );
  assert.equal(removed, 0);

  await assert.rejects(
    calendar.moveOccurrence({
      date: "2026-12-21",
      slot: "ig-morning",
      prepareAt: "06:00",
      draftBy: "07:00",
    }),
    (e) => e.code === "NOT_A_BLOG_SLOT",
  );
  await assert.rejects(
    calendar.moveOccurrence({
      date: "2026-12-21",
      slot: "morning",
      prepareAt: "09:00",
      draftBy: "08:00",
    }),
    (e) => e.code === "INVALID_TIME",
  );
  sources.state.jobs[0].status = "text_ready";
  sources.state.jobs[0].startedAt = new Date(NOW);
  await assert.rejects(
    calendar.moveOccurrence({
      date: "2026-12-21",
      slot: "morning",
      prepareAt: "06:00",
      draftBy: "07:00",
    }),
    (e) => e.code === "JOB_STARTED",
  );
});

// --- budget --------------------------------------------------------------------------

test("budget: actual vs estimated costs, 80/95% alerts, projections counted once", async () => {
  const settings = settingsWith({
    ...OPENAI_ON,
    imageGeneration: {
      openai: { enabled: true },
      budget: {
        totalUsd: 50,
        capUsd: 10,
        warnBelowUsd: 1,
        dailyLimit: 10,
        monthlyUsd: 2,
        weeklyUsd: null,
      },
    },
  });
  const ledger = [
    {
      key: "a",
      jobKey: "2026-12-18:morning",
      day: "2026-12-18",
      provider: "openai",
      model: "gpt-image-2.6-flare",
      purpose: "blog_banner",
      status: "succeeded",
      costSource: "usage",
      costUsd: 1.2,
      estimatedUsd: 1.5,
    },
    {
      key: "b",
      jobKey: "2026-12-19:ig-morning",
      day: "2026-12-19",
      provider: "openai",
      model: "gpt-image-2.6-flare",
      purpose: "instagram_square",
      status: "uncertain",
      costSource: "estimate",
      costUsd: 0.5,
      estimatedUsd: 0.5,
    },
    {
      key: "c",
      jobKey: "2026-12-19:evening",
      day: "2026-12-19",
      provider: "openai",
      model: "gpt-image-2.6-flare",
      purpose: "blog_banner",
      status: "reserved",
      costSource: "none",
      costUsd: 0,
      estimatedUsd: 0.2,
    },
  ];
  // A real planned job for tomorrow morning: counted once (not also projected).
  const pending = job({
    key: "2026-12-20:morning",
    date: "2026-12-20",
    slot: "morning",
    prepareAt: slotInstant("2026-12-20", "05:00", TZ),
    draftBy: slotInstant("2026-12-20", "08:00", TZ),
  });
  const { calendar } = calendarWith(settings, {
    ledger,
    jobs: [pending],
    budget: { spentUsd: 1.7, reservedUsd: 0.2 },
  });
  const budget = await calendar.budget({
    from: "2026-12-13",
    to: "2026-12-19",
    horizonDays: 7,
  });
  assert.equal(budget.currency, "USD");
  assert.equal(budget.inr, null);
  assert.equal(budget.periods.range.actualUsd, 1.2);
  assert.equal(budget.periods.range.settledEstimateUsd, 0.5);
  assert.equal(budget.periods.range.reservedUsd, 0.2);
  assert.equal(budget.periods.range.uncertain, 1);
  assert.equal(budget.daily.length, 7);
  assert.ok(budget.byPurpose.some((row) => row.key === "blog_banner"));
  const monthly = budget.limits.find((l) => l.id === "monthly");
  assert.equal(monthly.usedUsd, 1.9);
  assert.equal(monthly.percent, 95);
  assert.ok(budget.alerts.some((a) => a.code === "MONTHLY_95"));
  assert.ok(budget.alerts.some((a) => a.code === "UNCERTAIN"));
  assert.ok(budget.notTracked.some((n) => n.provider === "anthropic"));

  const tomorrow = budget.forecast.daily.find((d) => d.day === "2026-12-20");
  const projected = projectOccurrences(settings, {
    from: "2026-12-20",
    to: "2026-12-20",
    now: NOW,
  });
  // 3 social + 2 projected blogs + 1 real job = the same as 3 + 3 projected.
  assert.equal(projected.length, 6);
  assert.equal(tomorrow.items, 6);
  assert.ok(budget.forecast.expectedUsd > 0);
  assert.equal(budget.forecast.monthEndUsd > monthly.usedUsd, true);
  assert.ok(
    budget.alerts.some(
      (a) => a.code === "MONTHLY_PROJECTED" || a.code === "MONTHLY_95",
    ),
  );
});

test("overview lists today's work, awaiting approval and upcoming festivals (lunar ones needing a date)", async () => {
  const settings = settingsWith({
    festivals: {
      list: [
        {
          name: "Christmas",
          date: "2026-12-25",
          enabled: true,
          recurrence: "fixed",
        },
        { name: "Diwali", date: "2025-10-20", enabled: true },
      ],
    },
  });
  const { calendar } = calendarWith(settings, {
    posts: [
      {
        _id: "p1",
        title: "Draft",
        status: "draft",
        format: "image",
        platforms: ["instagram"],
        createdAt: new Date(NOW - 1000),
      },
    ],
  });
  const overview = await calendar.overview();
  assert.equal(overview.today, "2026-12-19");
  assert.equal(overview.awaitingApproval.posts, 1);
  assert.deepEqual(
    overview.festivals.list.map((f) => f.name),
    ["Christmas"],
  );
  assert.deepEqual(overview.festivals.needsDate, ["Diwali"]);
  assert.ok(overview.todayItems.some((i) => i.source === "projected"));
});

// --- weekly / monthly hard limits in the image service -------------------------------

test("a weekly limit refuses a paid picture before anything is sent", async () => {
  const image = await sharp({
    create: { width: 64, height: 64, channels: 3, background: "#0EA5C6" },
  })
    .png()
    .toBuffer();
  const store = createMemoryImageStore({ clock: () => NOW });
  const settings = settingsWith({
    imageGeneration: {
      openai: { enabled: true },
      budget: {
        totalUsd: 50,
        capUsd: 48,
        warnBelowUsd: 1,
        dailyLimit: 10,
        weeklyUsd: 0.05,
        monthlyUsd: null,
      },
    },
  });
  const calls = [];
  const service = createImageService({
    getSettings: async () => settings,
    getSecret: async () => "sk-test-0123456789abcdefghijklmnop",
    store,
    uploader: fakeUploader(),
    download: async () => image,
    providers: {
      generate: async (request) => {
        calls.push(request);
        return {
          buffer: image,
          mimeType: "image/webp",
          provider: "openai",
          model: request.model,
          usage: { input_tokens: 100, output_tokens: 1000 },
        };
      },
    },
    clock: () => NOW,
    log: { warn() {}, error() {}, info() {} },
  });
  // Earlier this week: $0.04 spent.
  store.rows.set("old", {
    key: "old",
    provider: "openai",
    day: weekStart("2026-12-19"),
    status: "succeeded",
    costUsd: 0.04,
    estimatedUsd: 0.04,
  });
  await assert.rejects(
    service.generate({ key: "k1", prompt: "a softener", size: "1024x1024" }),
    (e) => e.code === "WEEKLY_LIMIT",
  );
  assert.equal(calls.length, 0);
  assert.equal(store.rows.get("k1").status, "refused");
  assert.equal(monthEnd("2026-02-10"), "2026-02-28");
});

test("dispatcher: per-festival lead days, post time, yearly dates and the style note", async () => {
  const store = createMemoryStore();
  const settings = settingsWith({
    festivals: {
      leadDays: 2,
      list: [
        {
          name: "Republic Day",
          date: "2025-12-22",
          enabled: true,
          recurrence: "fixed",
          leadDays: 4,
          postAt: "07:00",
          style: "flag colours at sunrise",
          note: "National holiday",
        },
        // Stored date only: not repeated in 2026.
        { name: "Bathukamma", date: "2025-12-21", enabled: true },
      ],
    },
  });
  const dispatcher = createContentDispatcher({
    store,
    settingsService: { getContentSettings: async () => settings },
    clock: () => NOW,
    log: { log() {}, error() {} },
  });
  await dispatcher.run();
  const fest = store.jobs.filter((j) => j.channel === "instagram_festival");
  assert.deepEqual(
    fest.map((j) => j.key),
    ["2026-12-22:fest-republic-day"],
  );
  assert.equal(
    new Date(fest[0].draftBy).toISOString(),
    slotInstant("2026-12-22", "07:00", TZ).toISOString(),
  );
  assert.equal(
    fest[0].festival.note,
    "National holiday. Creative style: flag colours at sunrise",
  );
});

test("forecast with assumeEnabled shows what switching automation on would cost, without saving", async () => {
  const settings = settingsWith({ ...OPENAI_ON, enabled: false });
  const { calendar, sources } = calendarWith(settings, {});
  const off = await calendar.forecast({ days: 7 });
  assert.equal(off.projected.count, 0);
  const on = await calendar.forecast({ days: 7, assumeEnabled: "1" });
  assert.ok(on.projected.count > 0);
  assert.ok(on.projected.expectedUsd > 0);
  assert.equal(settings.enabled, false);
  assert.equal(sources.state.jobs.length, 0);
});
