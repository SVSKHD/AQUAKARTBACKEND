import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContentDispatcher } from "../src/content/dispatcher.js";
import { runContentJob } from "../src/content/runner.js";
import { addDays, localDate, slotInstant } from "../src/content/lib/time.js";
import {
  CONTENT_SCHEDULER_KEY,
  createContentAutomationSync,
} from "../src/content/schedulerSync.js";
import { describeActions } from "../src/services/scheduler/actions.js";
import { normalizeJobInput } from "../src/services/scheduler/schedule.js";
import { drainRuns } from "../src/services/scheduler/index.js";
import {
  createMemoryStore,
  fixedSettings,
  okStages,
  quietLog,
} from "./support/contentQueueFakes.js";

// 2026-12-05 09:30 IST: morning (draftBy 08:00) is over, afternoon
// (09:00-12:00) is due, evening (14:00-17:00) is not due yet.
const NOW = Date.parse("2026-12-05T04:00:00.000Z");
const MINUTE = 60 * 1000;

const setup = ({
  stages = okStages(),
  settings = fixedSettings(),
  now = NOW,
} = {}) => {
  const clock = { now };
  const store = createMemoryStore();
  const events = [];
  const settingsService = { getContentSettings: async () => settings };
  const dispatcher = createContentDispatcher({
    store,
    settingsService,
    channels: { blog: { name: "blog", stages } },
    owner: "test-owner",
    clock: () => clock.now,
    hooks: { onEvent: (event) => events.push(event) },
    log: quietLog,
  });
  return { clock, store, events, dispatcher, settings };
};

const jobByKey = (store, key) => store.jobs.find((job) => job.key === key);

test("slot times and dates follow the configured time zone", () => {
  assert.equal(
    slotInstant("2026-12-05", "08:00", "Asia/Kolkata").toISOString(),
    "2026-12-05T02:30:00.000Z",
  );
  // 01:30 IST on the 5th is still the 4th in UTC.
  assert.equal(
    localDate(Date.parse("2026-12-04T20:00:00Z"), "Asia/Kolkata"),
    "2026-12-05",
  );
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});

test("planning creates one job per date and slot, idempotently", async () => {
  const { dispatcher, store, settings } = setup();
  const first = await dispatcher.syncSlots(settings, new Date(NOW));
  // Today's morning slot is already over, so 2 today + 3 tomorrow.
  assert.equal(first.created, 5);
  assert.deepEqual(store.jobs.map((job) => job.key).sort(), [
    "2026-12-05:afternoon",
    "2026-12-05:evening",
    "2026-12-06:afternoon",
    "2026-12-06:evening",
    "2026-12-06:morning",
  ]);
  const second = await dispatcher.syncSlots(settings, new Date(NOW));
  assert.deepEqual(second, { created: 0, rescheduled: 0, removed: 0 });
  assert.equal(store.jobs.length, 5);
  const afternoon = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(afternoon.status, "planned");
  assert.equal(
    new Date(afternoon.draftBy).toISOString(),
    "2026-12-05T06:30:00.000Z",
  );
});

test("settings changes move or drop untouched jobs but never started ones", async () => {
  const { dispatcher, store, settings } = setup();
  await dispatcher.syncSlots(settings, new Date(NOW));
  jobByKey(store, "2026-12-06:morning").startedAt = new Date(NOW);

  const edited = fixedSettings({
    slots: [
      { name: "afternoon", prepareAt: "10:00", draftBy: "13:00" },
      { name: "evening", prepareAt: "14:00", draftBy: "17:00" },
    ],
  });
  const result = await dispatcher.syncSlots(edited, new Date(NOW));
  assert.equal(result.rescheduled, 2); // both afternoon jobs
  assert.equal(result.removed, 0); // tomorrow's morning job already started
  assert.equal(
    new Date(jobByKey(store, "2026-12-05:afternoon").draftBy).toISOString(),
    "2026-12-05T07:30:00.000Z",
  );
  assert.ok(jobByKey(store, "2026-12-06:morning"));

  jobByKey(store, "2026-12-06:morning").startedAt = null;
  const again = await dispatcher.syncSlots(edited, new Date(NOW));
  assert.equal(again.removed, 1);
  assert.equal(jobByKey(store, "2026-12-06:morning"), undefined);
});

test("does nothing while automation is off", async () => {
  const { dispatcher, store } = setup({
    settings: fixedSettings({ enabled: false }),
  });
  assert.deepEqual(await dispatcher.run(), { enabled: false });
  assert.equal(store.jobs.length, 0);
});

test("a due job runs through every step to an unpublished draft", async () => {
  const calls = [];
  const { dispatcher, store, events } = setup({ stages: okStages(calls) });
  const result = await dispatcher.run();

  assert.deepEqual(calls, [
    "2026-12-05:afternoon:plan",
    "2026-12-05:afternoon:write",
    "2026-12-05:afternoon:image",
    "2026-12-05:afternoon:brand",
    "2026-12-05:afternoon:validate",
    "2026-12-05:afternoon:draft",
  ]);
  const job = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(job.status, "drafted");
  assert.equal(job.blog, "blog1");
  assert.ok(job.finishedAt);
  assert.equal(job.lockedBy, null, "lease released");
  assert.deepEqual(
    job.history.map((entry) => entry.status),
    ["planned", "text_ready", "image_raw", "image_branded", "ready", "drafted"],
  );
  assert.equal(store.outputs.size, 6);
  assert.deepEqual([...store.assets.keys()].sort(), [
    "job1:branded",
    "job1:raw",
  ]);
  // Every saved output and status move went through a transaction.
  assert.equal(store.calls.transactions, 6); // plan output + 5 steps
  // Only the due job ran (concurrency 1, evening not due yet).
  assert.deepEqual(
    result.processed.map((p) => [p.key, p.outcome]),
    [["2026-12-05:afternoon", "done"]],
  );
  assert.equal(jobByKey(store, "2026-12-05:evening").status, "planned");
  assert.deepEqual(
    events.map((e) => e.type),
    ["drafted"],
  );
});

test("with a stage handler missing, jobs wait at that stage without using attempts", async () => {
  const { dispatcher, store } = setup({ stages: {} });
  const result = await dispatcher.run();
  const job = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(job.status, "planned");
  assert.equal(job.attempts, 0);
  assert.equal(job.lockedBy, null);
  assert.deepEqual(result.processed, [
    {
      key: "2026-12-05:afternoon",
      from: "planned",
      status: "planned",
      outcome: "waiting",
      stage: "plan",
    },
  ]);
});

test("a failing stage retries with 60 s then 120 s backoff, then fails", async () => {
  const calls = [];
  const stages = okStages(calls);
  stages.write = async () => {
    calls.push("write");
    const error = new Error("model overloaded");
    error.code = "PROVIDER_OVERLOADED";
    throw error;
  };
  const { dispatcher, store, clock, events } = setup({ stages });

  await dispatcher.run();
  let job = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(job.status, "planned");
  assert.equal(job.attempts, 1);
  assert.equal(job.nextAttemptAt.getTime(), NOW + MINUTE);
  assert.equal(job.lastError.code, "PROVIDER_OVERLOADED");

  // Not due again before the backoff ends.
  clock.now = NOW + 30 * 1000;
  assert.deepEqual((await dispatcher.run()).processed, []);

  clock.now = NOW + MINUTE;
  await dispatcher.run();
  job = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(job.attempts, 2);
  assert.equal(job.nextAttemptAt.getTime(), clock.now + 2 * MINUTE);

  clock.now += 2 * MINUTE;
  await dispatcher.run();
  job = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(job.status, "failed:write");
  assert.equal(job.lockedBy, null);
  // The plan output was saved once and reused on every retry.
  assert.deepEqual(calls, [
    "2026-12-05:afternoon:plan",
    "write",
    "write",
    "write",
  ]);
  assert.deepEqual(
    events.map((e) => [e.type, e.stage]),
    [["failed", "write"]],
  );
});

test("an error marked not retryable fails the job at once", async () => {
  const stages = okStages();
  stages.plan = async () => {
    const error = new Error("no topics left");
    error.retryable = false;
    throw error;
  };
  const { dispatcher, store } = setup({ stages });
  await dispatcher.run();
  assert.equal(jobByKey(store, "2026-12-05:afternoon").status, "failed:plan");
});

test("a stage returning no output counts as a failure", async () => {
  const stages = okStages();
  stages.plan = async () => ({});
  const { dispatcher, store } = setup({ stages });
  await dispatcher.run();
  const job = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(job.lastError.code, "INVALID_STAGE_RESULT");
  assert.equal(job.attempts, 1);
});

test("losing the job mid-commit rolls the step back", async () => {
  const { dispatcher, store } = setup();
  store.failTransitionOnce = true;
  const result = await dispatcher.run();
  assert.equal(result.processed[0].outcome, "lease_lost");
  const job = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(job.status, "planned");
  assert.equal(store.calls.rolledBack, 1);
  // plan (intermediate) stays saved; write was rolled back with the status.
  assert.deepEqual([...store.outputs.keys()], ["job1:plan"]);
});

test("a saved output is committed on resume instead of re-running the stage", async () => {
  const calls = [];
  const { dispatcher, store, settings } = setup({ stages: okStages(calls) });
  await dispatcher.syncSlots(settings, new Date(NOW));
  const job = jobByKey(store, "2026-12-05:afternoon");
  store.outputs.set(`${job._id}:plan`, { stage: "plan" });
  store.outputs.set(`${job._id}:write`, { stage: "write" });
  await dispatcher.run();
  assert.equal(job.status, "drafted");
  assert.ok(
    !calls.some((call) => call.endsWith(":plan") || call.endsWith(":write")),
  );
});

test("jobs past draftBy are marked missed and reported", async () => {
  const { dispatcher, store, clock, events, settings } = setup({
    stages: {},
  });
  await dispatcher.syncSlots(settings, new Date(NOW));
  clock.now = Date.parse("2026-12-05T06:31:00.000Z"); // 12:01 IST
  const result = await dispatcher.run();
  assert.equal(result.missed, 1);
  assert.equal(jobByKey(store, "2026-12-05:afternoon").status, "missed");
  assert.deepEqual(events, [
    {
      type: "missed",
      key: "2026-12-05:afternoon",
      from: "planned",
      kind: "slot",
      filledBy: null,
    },
  ]);
});

test("a shutdown signal stops the job without using an attempt", async () => {
  const controller = new AbortController();
  const stages = okStages();
  stages.write = async ({ signal }) => {
    controller.abort(new Error("shutdown"));
    assert.equal(signal.aborted, true, "stage signal follows the run signal");
    throw new Error("aborted");
  };
  const { dispatcher, store } = setup({ stages });
  const result = await dispatcher.run({ signal: controller.signal });
  assert.equal(result.processed[0].outcome, "stopped");
  const job = jobByKey(store, "2026-12-05:afternoon");
  assert.equal(job.attempts, 0);
  assert.equal(job.lockedBy, null);
});

test("the runner stops at draftBy even mid-pipeline", async () => {
  const clock = { now: NOW };
  const store = createMemoryStore();
  const stages = okStages();
  stages.image = async () => {
    clock.now = Date.parse("2026-12-05T06:30:00.000Z");
    return { output: {}, asset: { kind: "raw", mimeType: "image/png" } };
  };
  await store.ensureSlotJob(
    {
      key: "2026-12-05:afternoon",
      channel: "blog",
      kind: "slot",
      date: "2026-12-05",
      slot: "afternoon",
      timezone: "Asia/Kolkata",
      prepareAt: new Date("2026-12-05T03:30:00Z"),
      draftBy: new Date("2026-12-05T06:30:00Z"),
    },
    new Date(NOW),
  );
  const job = await store.claimNext(
    new Date(NOW),
    "me",
    new Date(NOW + MINUTE),
  );
  const result = await runContentJob(job, {
    store,
    channel: { stages },
    settings: fixedSettings(),
    owner: "me",
    clock: () => clock.now,
    log: quietLog,
  });
  assert.equal(result.outcome, "deadline");
  assert.equal(result.status, "image_raw");
});

test("the CRM switch turns the scheduler job on and off", async () => {
  const rows = [
    {
      key: CONTENT_SCHEDULER_KEY,
      enabled: false,
      scheduleType: "cron",
      cron: "*/5 * * * *",
      timezone: "Asia/Kolkata",
      nextRunAt: null,
    },
  ];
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
  let settings = fixedSettings();
  const listeners = [];
  const settingsService = {
    getContentSettings: async () => settings,
    onChange: (listener) => listeners.push(listener),
  };
  const { dispatcher, store } = setup();
  const sync = createContentAutomationSync({
    settingsService,
    dispatcher,
    ScheduledJob,
    clock: () => NOW,
    log: quietLog,
  });

  await sync.register();
  assert.equal(rows[0].enabled, true);
  assert.equal(rows[0].nextRunAt.toISOString(), "2026-12-05T04:05:00.000Z");
  assert.equal(store.jobs.length, 5, "slots planned straight away");

  settings = fixedSettings({ enabled: false });
  await listeners[0]({ type: "settings" });
  assert.equal(rows[0].enabled, false);
  assert.equal(rows[0].nextRunAt, null);
  assert.equal(store.jobs.length, 0, "untouched jobs cleared");

  // Secret changes do not touch the schedule.
  settings = fixedSettings();
  await listeners[0]({ type: "secret", name: "anthropic_api_key" });
  assert.equal(rows[0].enabled, false);
});

test("content.dispatch is a built-in action that custom jobs cannot use", () => {
  const action = describeActions().find((a) => a.key === "content.dispatch");
  assert.equal(action.systemOnly, true);
  const { error } = normalizeJobInput({
    name: "Mine",
    action: "content.dispatch",
    scheduleType: "cron",
    cron: "0 9 * * *",
  });
  assert.match(error, /reserved for built-in jobs/);
});

test("scheduler shutdown resolves at once when nothing is running", async () => {
  const started = Date.now();
  assert.deepEqual(await drainRuns({ drainMs: 5000 }), { pending: [] });
  assert.ok(Date.now() - started < 1000);
});

test("no content automation code can publish a blog", () => {
  const root = fileURLToPath(new URL("../src/content/", import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) files.push(full);
    }
  };
  walk(root);
  assert.ok(files.length > 5);
  for (const file of files) {
    const code = fs
      .readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /publishBlog|revalidat/i, file);
    // Instagram posts only ever end as drafts for staff approval.
    assert.doesNotMatch(
      code,
      /publishSocialPost|reviewSocialPost|publishInstagram|media_publish/i,
      file,
    );
    assert.doesNotMatch(code, /status\s*:\s*["']published["']/, file);
  }
});

test("stages get real ObjectIds, not structuredClone copies", async () => {
  const { default: mongoose } = await import("mongoose");
  const { copyForStage } = await import("../src/content/runner.js");
  const id = new mongoose.Types.ObjectId();
  const copy = copyForStage({ _id: id, at: new Date(NOW), list: [{ id }] });
  assert.ok(copy._id instanceof mongoose.Types.ObjectId);
  assert.equal(String(copy.list[0].id), String(id));
  assert.equal(copy.at.getTime(), NOW);

  // Production failure (2026-12-06): the plan stage reserved its topic with
  // a { i0, i1, i2, i3 } object and Mongoose threw a CastError.
  const store = createMemoryStore();
  await store.ensureSlotJob(
    {
      key: "2026-12-05:afternoon",
      channel: "blog",
      kind: "slot",
      date: "2026-12-05",
      slot: "afternoon",
      timezone: "Asia/Kolkata",
      prepareAt: new Date("2026-12-05T03:30:00Z"),
      draftBy: new Date("2026-12-05T06:30:00Z"),
    },
    new Date(NOW),
  );
  store.jobs[0]._id = id;
  const job = await store.claimNext(
    new Date(NOW),
    "me",
    new Date(NOW + MINUTE),
  );
  const seen = [];
  const stages = okStages();
  const plan = stages.plan;
  stages.plan = async (args) => {
    seen.push(args.job._id);
    return plan(args);
  };
  await runContentJob(job, {
    store,
    channel: { stages },
    settings: fixedSettings(),
    owner: "me",
    clock: () => NOW,
    log: quietLog,
  });
  assert.ok(seen.length > 0);
  assert.ok(seen[0] instanceof mongoose.Types.ObjectId);
  assert.ok(mongoose.isValidObjectId(seen[0]));
});
