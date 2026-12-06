import test from "node:test";
import assert from "node:assert/strict";
import {
  RETRY_WINDOW_MS,
  createJobActions,
  triggeredByOf,
  jobDetail,
  resumeStatusFor,
} from "../src/content/jobActions.js";

// Phase 6 staff actions: every write is conditional on the status the CRM
// saw and on the job not being leased; nothing publishes.

const NOW = new Date("2026-12-06T02:00:00Z"); // 07:30 IST

// Tiny in-memory model: enough of findOne/find/updateOne for these filters.
const matches = (doc, filter) =>
  Object.entries(filter).every(([field, want]) => {
    if (field === "$or") return want.some((part) => matches(doc, part));
    const have = doc[field] ?? null;
    if (want && typeof want === "object" && !(want instanceof Date)) {
      if ("$lt" in want) return have !== null && have < want.$lt;
      return false;
    }
    return String(have) === String(want);
  });

const jobModel = (jobs) => ({
  rows: jobs,
  findOne(filter) {
    const row = jobs.find((doc) => matches(doc, filter)) || null;
    return {
      lean: async () => (row ? structuredClone(row) : null),
      select: () => ({ lean: async () => (row ? structuredClone(row) : null) }),
    };
  },
  async updateOne(filter, update) {
    const row = jobs.find((doc) => matches(doc, filter));
    if (!row) return { modifiedCount: 0 };
    Object.assign(row, update.$set || {});
    if (update.$push?.history)
      row.history = [...(row.history || []), ...update.$push.history.$each];
    return { modifiedCount: 1 };
  },
});

const emptyModel = {
  find: () => ({ select: () => ({ lean: async () => [] }) }),
};

const job = (over = {}) => ({
  _id: "j1",
  key: "2026-12-06:morning",
  kind: "slot",
  date: "2026-12-06",
  slot: "morning",
  status: "planned",
  prepareAt: new Date("2026-12-05T23:30:00Z"),
  draftBy: new Date("2026-12-06T02:30:00Z"),
  attempts: 0,
  lockUntil: null,
  filledBy: null,
  history: [{ status: "planned", at: new Date("2026-12-05T00:00:00Z") }],
  ...over,
});

const setup = (rows, { enabled = true } = {}) => {
  const Job = jobModel(rows);
  const runs = [];
  const actions = createJobActions({
    Job,
    Output: emptyModel,
    Asset: emptyModel,
    ScheduledJob: {},
    settingsService: { getContentSettings: async () => ({ enabled }) },
    runScheduledJob: async (key, userId) => {
      runs.push({ key, userId });
      return { started: true };
    },
    clock: () => NOW.getTime(),
  });
  return { Job, runs, actions };
};

test("retry restarts at the failed step and starts the blog job", async () => {
  const rows = [
    job({
      status: "failed:image",
      attempts: 3,
      lastError: { stage: "image", code: "TIMEOUT" },
      draftBy: new Date("2026-12-06T06:30:00Z"),
    }),
  ];
  const { actions, runs } = setup(rows);
  const result = await actions.retry("2026-12-06:morning", {
    seenStatus: "failed:image",
    actor: "Ravi",
    userId: "667919c1c92474df418ff939",
  });
  assert.equal(result.resumedAt, "text_ready");
  assert.equal(result.deadlineMoved, false);
  assert.equal(rows[0].status, "text_ready");
  assert.equal(rows[0].attempts, 0);
  assert.equal(rows[0].lastError, null);
  assert.match(rows[0].history.at(-1).note, /retried by Ravi/);
  // The scheduler gets the admin user id, never the name/email.
  assert.deepEqual(runs, [
    { key: "content-automation", userId: "667919c1c92474df418ff939" },
  ]);
});

test("retry of a missed slot resumes where it stopped and moves the deadline", async () => {
  const rows = [
    job({
      status: "missed",
      draftBy: new Date("2026-12-06T01:30:00Z"),
      history: [
        { status: "planned", at: NOW },
        { status: "image_raw", from: "text_ready", at: NOW },
        { status: "missed", from: "image_raw", at: NOW },
      ],
    }),
  ];
  const { actions } = setup(rows);
  const result = await actions.retry("2026-12-06:morning");
  assert.equal(result.resumedAt, "image_raw");
  assert.equal(result.deadlineMoved, true);
  assert.equal(rows[0].draftBy.getTime(), NOW.getTime() + RETRY_WINDOW_MS);
});

test("a failed validation is retried from the article", () => {
  assert.equal(resumeStatusFor({ status: "failed:validate" }), "planned");
  assert.equal(resumeStatusFor({ status: "failed:write" }), "planned");
  assert.equal(resumeStatusFor({ status: "failed:draft" }), "ready");
});

test("retry is refused when a spare post already took the slot", async () => {
  const rows = [
    job({ status: "failed:write", filledBy: "2026-12-06:buffer-1" }),
  ];
  const { actions, runs } = setup(rows);
  await assert.rejects(
    actions.retry("2026-12-06:morning"),
    (error) => error.code === "ALREADY_FILLED" && error.status === 409,
  );
  assert.equal(rows[0].status, "failed:write");
  assert.equal(runs.length, 0);
});

test("an action is refused when the job moved since the CRM looked", async () => {
  const rows = [job({ status: "text_ready" })];
  const { actions } = setup(rows);
  await assert.rejects(
    actions.skip("2026-12-06:morning", { seenStatus: "planned" }),
    (error) => error.code === "JOB_CHANGED",
  );
  assert.equal(rows[0].status, "text_ready");
});

test("skip refuses a job a worker holds, and spares are never skipped", async () => {
  const leased = [job({ lockUntil: new Date(NOW.getTime() + 60_000) })];
  await assert.rejects(
    setup(leased).actions.skip("2026-12-06:morning"),
    (error) => error.code === "JOB_RUNNING",
  );
  const spare = [job({ kind: "buffer", key: "2026-12-06:buffer-1" })];
  await assert.rejects(
    setup(spare).actions.skip("2026-12-06:buffer-1"),
    (error) => error.code === "NOT_SKIPPABLE",
  );
});

test("skip, then retry resumes the skipped slot", async () => {
  const rows = [job({ status: "text_ready" })];
  const { actions } = setup(rows);
  await actions.skip("2026-12-06:morning", { actor: "Sita" });
  assert.equal(rows[0].status, "skipped");
  assert.match(rows[0].history.at(-1).note, /skipped by Sita/);
  const result = await actions.retry("2026-12-06:morning", {
    seenStatus: "skipped",
  });
  assert.equal(result.resumedAt, "text_ready");
  assert.match(rows[0].history.at(-1).note, /^resumed/);
});

test("run now pulls the prepare time forward and starts the blog job", async () => {
  const rows = [
    job({
      key: "2026-12-06:afternoon",
      slot: "afternoon",
      prepareAt: new Date("2026-12-06T03:30:00Z"),
      draftBy: new Date("2026-12-06T06:30:00Z"),
    }),
  ];
  const { actions, runs } = setup(rows);
  await actions.runNow("2026-12-06:afternoon", { seenStatus: "planned" });
  assert.equal(rows[0].prepareAt.getTime(), NOW.getTime());
  assert.equal(rows[0].status, "planned");
  assert.equal(runs.length, 1);
});

test("retry and run now need automation on; skip does not", async () => {
  const rows = [job({ status: "failed:plan" })];
  const { actions } = setup(rows, { enabled: false });
  await assert.rejects(
    actions.retry("2026-12-06:morning"),
    (error) => error.code === "AUTOMATION_OFF",
  );
  await assert.rejects(
    actions.runNow("2026-12-06:morning"),
    (error) => error.code === "AUTOMATION_OFF",
  );
  const planned = [job()];
  await setup(planned, { enabled: false }).actions.skip("2026-12-06:morning");
  assert.equal(planned[0].status, "skipped");
});

test("only the watchdog and the blog job can be run from the CRM", async () => {
  const { actions, runs } = setup([]);
  await actions.runScheduled("watchdog", {
    userId: "667919c1c92474df418ff939",
  });
  assert.deepEqual(runs, [
    { key: "content-watchdog", userId: "667919c1c92474df418ff939" },
  ]);
  await assert.rejects(
    actions.runScheduled("content-daily-summary"),
    (error) => error.code === "UNKNOWN_JOB",
  );
});

test("detail shows the article, checks and possible actions", () => {
  const detail = jobDetail(
    job({
      status: "failed:validate",
      lastError: { code: "VALIDATION_FAILED" },
    }),
    {
      plan: { title: "Hard water in Hyderabad", keyword: "hard water" },
      write: {
        blog: {
          title: "Hard water",
          slug: "hard-water",
          description: "<p>Hi</p>",
        },
        primaryKeyword: "hard water",
        wordCount: 1200,
      },
      validate: { checks: [{ id: "words", ok: false, detail: "Too short" }] },
    },
    {},
  );
  assert.equal(detail.article.html, "<p>Hi</p>");
  assert.equal(detail.plan.keyword, "hard water");
  assert.deepEqual(detail.actions, { retry: true, skip: false, runNow: false });
});

test("only an admin user id is recorded as who started a run", () => {
  // Production 2026-12-06: an email here made the run record fail after the
  // blog job was locked, so it stayed "running" for 26 minutes.
  assert.equal(
    triggeredByOf("667919c1c92474df418ff939"),
    "667919c1c92474df418ff939",
  );
  assert.equal(triggeredByOf("aquakart@aquakart.co.in"), undefined);
  assert.equal(triggeredByOf(undefined), undefined);
});
