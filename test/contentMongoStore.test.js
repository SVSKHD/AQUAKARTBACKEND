import test from "node:test";
import assert from "node:assert/strict";
import { createMongoContentStore } from "../src/content/queue/mongoStore.js";

// Checks the queries the Mongo store sends: every move is conditional on the
// status and the lease owner, inserts are upserts, duplicates are tolerated.

const recorder = (results = {}) => {
  const calls = [];
  const model = new Proxy(
    {},
    {
      get:
        (_target, method) =>
        (...args) => {
          calls.push({ method, args });
          const value = results[method];
          if (value instanceof Error) throw value;
          const resolved = typeof value === "function" ? value(...args) : value;
          return {
            lean: async () => resolved,
            select: () => ({ lean: async () => resolved }),
            then: (ok, fail) => Promise.resolve(resolved).then(ok, fail),
          };
        },
    },
  );
  return { model, calls };
};

const NOW = new Date("2026-12-05T04:00:00Z");
const noTransactions = { db: { admin: () => ({ command: async () => ({}) }) } };

test("planning upserts on (date, slot) and tolerates a race", async () => {
  const job = recorder({ updateOne: { upsertedCount: 1 } });
  const store = createMongoContentStore({
    Job: job.model,
    connection: noTransactions,
  });
  const result = await store.ensureSlotJob(
    { key: "2026-12-05:evening", date: "2026-12-05", slot: "evening" },
    NOW,
  );
  assert.deepEqual(result, { created: true });
  const [filter, update, options] = job.calls[0].args;
  assert.deepEqual(filter, { date: "2026-12-05", slot: "evening" });
  assert.equal(update.$setOnInsert.status, "planned");
  assert.equal(options.upsert, true);

  const duplicate = Object.assign(new Error("dup"), { code: 11000 });
  const racing = createMongoContentStore({
    Job: recorder({ updateOne: duplicate }).model,
    connection: noTransactions,
  });
  assert.deepEqual(
    await racing.ensureSlotJob({ date: "2026-12-05", slot: "evening" }, NOW),
    { created: false },
  );
});

test("status moves and failures are conditional on status and owner", async () => {
  const job = recorder({ updateOne: { modifiedCount: 1 } });
  const store = createMongoContentStore({
    Job: job.model,
    connection: noTransactions,
  });
  assert.equal(
    await store.transition(
      {
        id: "j1",
        owner: "me",
        from: "ready",
        to: "drafted",
        set: { blog: "b1" },
        at: NOW,
        terminal: true,
      },
      "session",
    ),
    true,
  );
  const [filter, update, options] = job.calls[0].args;
  assert.deepEqual(filter, { _id: "j1", status: "ready", lockedBy: "me" });
  assert.equal(update.$set.status, "drafted");
  assert.equal(update.$set.blog, "b1");
  assert.equal(update.$set.finishedAt, NOW);
  assert.equal(options.session, "session");

  await store.recordFailure({
    id: "j1",
    owner: "me",
    from: "text_ready",
    stage: "image",
    attempts: 3,
    nextAttemptAt: null,
    failed: true,
    error: { code: "TIMEOUT", message: "slow" },
    at: NOW,
  });
  const [failFilter, failUpdate] = job.calls[1].args;
  assert.deepEqual(failFilter, {
    _id: "j1",
    status: "text_ready",
    lockedBy: "me",
  });
  assert.equal(failUpdate.$set.status, "failed:image");
});

test("claiming only picks due, unleased jobs, earliest draftBy first", async () => {
  const job = recorder({ findOneAndUpdate: null });
  const store = createMongoContentStore({
    Job: job.model,
    connection: noTransactions,
  });
  assert.equal(
    await store.claimNext(NOW, "me", new Date(NOW.getTime() + 1000)),
    null,
  );
  const [filter, update, options] = job.calls[0].args;
  assert.deepEqual(filter.prepareAt, { $lte: NOW });
  assert.deepEqual(filter.draftBy, { $gt: NOW });
  assert.equal(filter.$and.length, 2);
  assert.equal(update.$set.lockedBy, "me");
  assert.deepEqual(options.sort, { draftBy: 1 });
});

test("outputs are upserted per (job, stage) inside the given session", async () => {
  const output = recorder({ updateOne: {} });
  const asset = recorder({ updateOne: {} });
  const store = createMongoContentStore({
    Output: output.model,
    Asset: asset.model,
    connection: noTransactions,
  });
  await store.saveOutput(
    {
      jobId: "j1",
      stage: "brand",
      data: { ok: true },
      asset: { kind: "branded", mimeType: "image/webp" },
      at: NOW,
    },
    "s",
  );
  assert.deepEqual(output.calls[0].args[0], { job: "j1", stage: "brand" });
  assert.deepEqual(output.calls[0].args[2], { upsert: true, session: "s" });
  assert.deepEqual(asset.calls[0].args[0], { job: "j1", kind: "branded" });
});

test("without a replica set the transaction helper runs the work directly", async () => {
  const store = createMongoContentStore({ connection: noTransactions });
  assert.equal(
    await store.withTransaction(async (session) => session ?? "direct"),
    "direct",
  );
});

test("stage job fields are only set while the job is leased to us", async () => {
  const job = recorder({ updateOne: { matchedCount: 1 } });
  const store = createMongoContentStore({
    Job: job.model,
    connection: noTransactions,
  });
  assert.equal(
    await store.setJobFields(
      { id: "j1", owner: "me", set: { topic: "t1" } },
      "s",
    ),
    true,
  );
  assert.deepEqual(job.calls[0].args, [
    { _id: "j1", lockedBy: "me" },
    { $set: { topic: "t1" } },
    { session: "s" },
  ]);
});
