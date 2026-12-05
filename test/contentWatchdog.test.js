import test from "node:test";
import assert from "node:assert/strict";
import {
  WATCHDOG_LIMITS,
  createContentWatchdog,
} from "../src/content/watchdog.js";
import { createBufferRefill } from "../src/content/bufferRefill.js";
import {
  buildSummaryText,
  createDailySummary,
} from "../src/content/dailySummary.js";
import { createContentDispatcher } from "../src/content/dispatcher.js";
import {
  createContentAutomationSync,
  CONTENT_SCHEDULER_KEYS,
} from "../src/content/schedulerSync.js";
import { describeActions } from "../src/services/scheduler/actions.js";
import { blogSettings } from "./support/contentBlogFakes.js";
import {
  createMemoryStore,
  fixedSettings,
  okStages,
  quietLog,
} from "./support/contentQueueFakes.js";

const NOW = Date.parse("2026-12-05T06:10:00.000Z"); // 11:40 IST
const MIN = 60 * 1000;

const lean = (value) => ({
  lean: async () => value,
  select: () => ({ lean: async () => value }),
});

const stateModel = () => {
  const rows = new Map();
  return {
    rows,
    findOne: ({ key }) =>
      lean(rows.get(key) ? structuredClone(rows.get(key)) : null),
    updateOne: async ({ key }, { $set }) =>
      rows.set(key, { key, ...(rows.get(key) || {}), ...$set }),
  };
};

const jobModel = (jobs, spares = 0) => ({
  find: () => lean(jobs),
  countDocuments: async () => spares,
});

const setupWatchdog = ({
  dispatcher = {
    enabled: true,
    lastRunAt: new Date(NOW - 3 * MIN),
    lastStatus: "success",
  },
  jobs = [],
  spares = 2,
  key = "sk-ant-key",
  settings = blogSettings(),
  storage = {},
} = {}) => {
  const clock = { now: NOW };
  const sent = [];
  const State = stateModel();
  const watchdog = createContentWatchdog({
    settingsService: { getContentSettings: async () => settings },
    getSecret: async () => key,
    ScheduledJob: { findOne: () => lean(dispatcher) },
    Job: jobModel(jobs, spares),
    State,
    alerts: { notify: async (text) => (sent.push(text), { sent: true }) },
    storage,
    clock: () => clock.now,
    log: quietLog,
  });
  return { watchdog, sent, State, clock };
};

test("a healthy pipeline produces no findings and no alerts", async () => {
  const { watchdog, sent, State } = setupWatchdog();
  const result = await watchdog.run();
  assert.deepEqual(result.findings, []);
  assert.deepEqual(sent, []);
  assert.equal(State.rows.get("last_run").data.enabled, true);
});

test("does nothing but record itself while automation is off", async () => {
  const { watchdog, sent, State } = setupWatchdog({
    settings: { ...blogSettings(), enabled: false },
  });
  assert.deepEqual(await watchdog.run(), { enabled: false });
  assert.deepEqual(sent, []);
  assert.deepEqual(State.rows.get("last_run").data, {
    enabled: false,
    findings: [],
  });
});

test("reports a stalled or failing blog job, a missing key, at-risk and stuck slots", async () => {
  const { watchdog, sent } = setupWatchdog({
    dispatcher: {
      enabled: true,
      lastRunAt: new Date(NOW - 40 * MIN),
      lastStatus: "failed",
      lastError: "Mongo timeout",
    },
    key: null,
    spares: 0,
    jobs: [
      // Deadline 12:00 IST in 20 minutes, still at image_raw.
      {
        key: "2026-12-05:afternoon",
        kind: "slot",
        status: "image_raw",
        prepareAt: new Date(NOW - 140 * MIN),
        draftBy: new Date(NOW + 20 * MIN),
        updatedAt: new Date(NOW - 60 * MIN),
        lastError: { code: "TIMEOUT" },
      },
      // Waiting on a retry: not stuck.
      {
        key: "2026-12-05:evening",
        kind: "slot",
        status: "planned",
        prepareAt: new Date(NOW - 60 * MIN),
        draftBy: new Date(NOW + 300 * MIN),
        updatedAt: new Date(NOW - 60 * MIN),
        nextAttemptAt: new Date(NOW + 2 * MIN),
      },
    ],
  });
  const result = await watchdog.run();
  assert.deepEqual(result.findings.map((f) => f.key).sort(), [
    "at_risk:2026-12-05:afternoon",
    "buffer_empty",
    "dispatcher_failing",
    "dispatcher_stalled",
    "missing_anthropic_key",
    "stuck:2026-12-05:afternoon",
  ]);
  // Info findings (buffer_empty) are not sent.
  assert.equal(sent.length, 5);
  assert.ok(sent.some((t) => /has not run for 40 minutes/.test(t)));
  assert.ok(
    sent.some((t) =>
      /20 minutes to its deadline \(last error: TIMEOUT\)/.test(t),
    ),
  );
});

test("each problem is alerted at most once every 6 hours", async () => {
  const { watchdog, sent, clock } = setupWatchdog({ key: null });
  await watchdog.run();
  assert.equal(sent.length, 1);
  clock.now += 10 * MIN;
  await watchdog.run();
  assert.equal(sent.length, 1, "repeat suppressed");
  clock.now += WATCHDOG_LIMITS.alertEveryMs;
  // The dispatcher is now "stale" too in this fake; only count the key alert.
  await watchdog.run();
  assert.equal(sent.filter((t) => /Anthropic/.test(t)).length, 2);
});

test("a blog job switched off in Jobs is reported", async () => {
  const { watchdog } = setupWatchdog({ dispatcher: { enabled: false } });
  const result = await watchdog.run();
  assert.deepEqual(
    result.findings.map((f) => f.key),
    ["dispatcher_off"],
  );
});

test("storage is checked hourly and warns near the Cloudinary limit or low disk", async () => {
  let calls = 0;
  const { watchdog, clock } = setupWatchdog({
    storage: {
      cloudinaryUsage: async () => (calls++, 91.4),
      diskFreeBytes: async () => 100 * 1024 * 1024,
    },
  });
  const first = await watchdog.run();
  assert.deepEqual(first.findings.map((f) => f.key).sort(), [
    "cloudinary_usage",
    "disk_low",
  ]);
  clock.now += 10 * MIN;
  const second = await watchdog.run();
  assert.equal(calls, 1, "not re-checked within the hour");
  assert.equal(second.findings.length, 2, "last reading still reported");
  clock.now += 60 * MIN;
  await watchdog.run();
  assert.equal(calls, 2);

  const failing = setupWatchdog({
    storage: {
      cloudinaryUsage: async () => {
        throw new Error("401");
      },
    },
  });
  const result = await failing.watchdog.run();
  assert.deepEqual(result.findings, []);
  assert.equal(result.storage.cloudinaryError, "401");
});

// ---- buffer refill ------------------------------------------------------------

test("the nightly refill creates spare jobs up to the buffer size", async () => {
  const store = createMemoryStore();
  const Job = {
    countDocuments: async () =>
      store.jobs.filter((j) => j.kind === "buffer" && j.status !== "drafted")
        .length,
  };
  const settings = { ...fixedSettings(), bufferTarget: 3 };
  const refill = createBufferRefill({
    settingsService: { getContentSettings: async () => settings },
    store,
    Job,
    clock: () => NOW,
  });
  const first = await refill.run();
  assert.deepEqual(first.created, [
    "2026-12-05:buffer-1",
    "2026-12-05:buffer-2",
    "2026-12-05:buffer-3",
  ]);
  assert.equal(store.jobs[0].kind, "buffer");
  assert.equal(store.jobs[0].prepareAt.getTime(), NOW);
  const again = await refill.run();
  assert.deepEqual(again.created, []);
  // One spare used: the next night adds one.
  store.jobs[0].status = "drafted";
  const next = await refill.run();
  assert.deepEqual(next.created, ["2026-12-05:buffer-4"]);
  const off = createBufferRefill({
    settingsService: {
      getContentSettings: async () => ({ ...settings, enabled: false }),
    },
    store,
    Job,
  });
  assert.deepEqual(await off.run(), { enabled: false });
});

test("a spare job is written and checked, then waits as 'buffer' instead of being drafted", async () => {
  const store = createMemoryStore();
  const calls = [];
  const buffered = [];
  const settings = {
    ...fixedSettings(),
    slots: [{ name: "evening", prepareAt: "14:00", draftBy: "17:00" }],
  };
  const dispatcher = createContentDispatcher({
    store,
    settingsService: { getContentSettings: async () => settings },
    channels: {
      blog: {
        name: "blog",
        stages: okStages(calls),
        onBuffered: async ({ job }) => buffered.push(job.key),
      },
    },
    owner: "me",
    clock: () => NOW,
    log: quietLog,
  });
  await store.ensureSlotJob(
    {
      key: "2026-12-05:buffer-1",
      channel: "blog",
      kind: "buffer",
      date: "2026-12-05",
      slot: "buffer-1",
      timezone: "Asia/Kolkata",
      prepareAt: new Date(NOW - MIN),
      draftBy: new Date(NOW + 600 * MIN),
    },
    new Date(NOW),
  );
  await dispatcher.run();
  const spare = store.jobs.find((j) => j.key === "2026-12-05:buffer-1");
  assert.equal(spare.status, "buffer");
  assert.ok(!calls.some((c) => c.endsWith(":draft")), "not drafted");
  assert.deepEqual(buffered, ["2026-12-05:buffer-1"]);
  assert.equal(spare.lockedBy, null);
});

// ---- daily summary --------------------------------------------------------------

test("the daily summary lists slots, drafts with links and spare posts", async () => {
  const settings = {
    ...blogSettings(),
    links: { crmDraftUrl: "https://crm.example/blogs/{id}" },
  };
  const board = {
    date: "2026-12-05",
    jobs: [
      { slot: "morning", status: "drafted", title: "RO Guide", blogId: "b1" },
      {
        slot: "afternoon",
        status: "failed:write",
        lastError: { code: "TIMEOUT" },
        filledBy: "2026-12-04:buffer-1",
      },
      { slot: "evening", status: "missed", filledBy: null },
    ],
    buffer: {
      ready: 2,
      target: 5,
      jobs: [
        {
          key: "2026-12-04:buffer-1",
          status: "drafted",
          fillsSlot: "2026-12-05:afternoon",
          title: "Softener care",
          blogId: "b2",
        },
      ],
    },
  };
  const text = buildSummaryText(board, settings);
  assert.match(text, /^📰 Blog drafts for 2026-12-05: 1 of 3 slots drafted\./);
  assert.match(
    text,
    /✅ \*\*morning\*\*: RO Guide — https:\/\/crm\.example\/blogs\/b1/,
  );
  assert.match(
    text,
    /❌ \*\*afternoon\*\*: failed at write \(TIMEOUT\); spare 2026-12-04:buffer-1 used/,
  );
  assert.match(text, /⏰ \*\*evening\*\*: missed its deadline/);
  assert.match(
    text,
    /♻️ Spare for 2026-12-05:afternoon: Softener care — https:\/\/crm\.example\/blogs\/b2/,
  );
  assert.match(text, /Spare posts ready: 2 of 5\./);

  const sent = [];
  const summary = createDailySummary({
    settingsService: { getContentSettings: async () => settings },
    board: { list: async () => board },
    alerts: { notify: async (t) => (sent.push(t), { sent: true }) },
  });
  const result = await summary.run();
  assert.equal(result.sent, true);
  assert.equal(sent[0], text);
});

// ---- scheduler wiring -------------------------------------------------------------

test("the CRM switch turns all four content jobs on and off", async () => {
  const rows = CONTENT_SCHEDULER_KEYS.map((key) => ({
    key,
    enabled: false,
    scheduleType: "cron",
    cron: "*/10 * * * *",
    timezone: "Asia/Kolkata",
    nextRunAt: null,
  }));
  const ScheduledJob = {
    findOne: ({ key }) => ({
      lean: async () => rows.find((r) => r.key === key) ?? null,
    }),
    updateOne: async ({ key }, { $set }) =>
      Object.assign(
        rows.find((r) => r.key === key),
        $set,
      ),
  };
  const sync = createContentAutomationSync({
    settingsService: {
      getContentSettings: async () => fixedSettings(),
      onChange: () => {},
    },
    dispatcher: { syncSlots: async () => ({}), clearUntouched: async () => 0 },
    ScheduledJob,
    clock: () => NOW,
    log: quietLog,
  });
  await sync.apply();
  assert.ok(rows.every((r) => r.enabled && r.nextRunAt));
});

test("the maintenance actions are built-in only", () => {
  const actions = describeActions().filter((a) => a.key.startsWith("content."));
  assert.deepEqual(actions.map((a) => a.key).sort(), [
    "content.buffer_refill",
    "content.daily_summary",
    "content.dispatch",
    "content.watchdog",
  ]);
  assert.ok(actions.every((a) => a.systemOnly));
});
