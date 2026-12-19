import mongoose from "mongoose";
import ContentJob from "../../models/content/contentJob.js";
import ContentOutput from "../../models/content/contentOutput.js";
import ContentAsset from "../../models/content/contentAsset.js";
import { RUNNABLE } from "../statuses.js";

// MongoDB implementation of the content queue store. The runner and the
// dispatcher only talk to this interface, so their logic is tested against an
// in-memory store (test/support/contentQueueFakes.js) with the same rules.
//
// Every write is conditional (status + lease owner) and every insert is an
// upsert on a unique key, so a retry or a second instance can never create a
// duplicate job or move a job it does not hold.

const HISTORY_LIMIT = 50;

const lockFree = (now) => ({
  $or: [{ lockUntil: null }, { lockUntil: { $lt: now } }],
});

const historyPush = (entry) => ({
  history: { $each: [entry], $slice: -HISTORY_LIMIT },
});

// Untouched = planned, never picked up and not leased: safe to move or drop
// when the slot settings change. A job staff moved in the Content Calendar
// (timesPinned) keeps its own times.
const untouched = (now) => ({
  kind: "slot",
  status: "planned",
  startedAt: null,
  timesPinned: { $ne: true },
  ...lockFree(now),
});

let transactionSupport;

// Transactions need a replica set or sharded cluster (Atlas always is).
export const supportsTransactions = async (
  connection = mongoose.connection,
) => {
  if (transactionSupport !== undefined) return transactionSupport;
  try {
    const hello = await connection.db.admin().command({ hello: 1 });
    transactionSupport = Boolean(hello.setName || hello.msg === "isdbgrid");
  } catch {
    transactionSupport = false;
  }
  return transactionSupport;
};

export const createMongoContentStore = ({
  connection = mongoose.connection,
  Job = ContentJob,
  Output = ContentOutput,
  Asset = ContentAsset,
} = {}) => ({
  // Without transaction support the runner still stays correct: outputs are
  // upserts written before the conditional status move, so a crash between
  // the two only means the stage is re-committed on the next run.
  async withTransaction(fn) {
    if (!(await supportsTransactions(connection))) return fn(null);
    const session = await connection.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } finally {
      await session.endSession();
    }
  },

  async ensureSlotJob(job, now) {
    try {
      const result = await Job.updateOne(
        { date: job.date, slot: job.slot },
        {
          $setOnInsert: {
            ...job,
            status: "planned",
            history: [{ status: "planned", at: now, note: "planned" }],
          },
        },
        { upsert: true },
      );
      return { created: result.upsertedCount > 0 };
    } catch (error) {
      if (error?.code === 11000) return { created: false };
      throw error;
    }
  },

  async rescheduleUntouched(key, fields, now) {
    const result = await Job.updateOne(
      {
        key,
        ...untouched(now),
        $nor: [
          {
            prepareAt: fields.prepareAt,
            draftBy: fields.draftBy,
            timezone: fields.timezone,
          },
        ],
      },
      { $set: fields },
    );
    return result.modifiedCount;
  },

  async removeUntouched({ fromDate, keepKeys = [] }, now) {
    const result = await Job.deleteMany({
      ...untouched(now),
      date: { $gte: fromDate },
      key: { $nin: keepKeys },
    });
    return result.deletedCount;
  },

  async markMissed(now) {
    const filter = {
      status: { $in: RUNNABLE },
      draftBy: { $lte: now },
      ...lockFree(now),
    };
    const candidates = await Job.find(filter).select("key status kind").lean();
    const missed = [];
    for (const job of candidates) {
      const result = await Job.updateOne(
        { _id: job._id, ...filter },
        {
          $set: {
            status: "missed",
            finishedAt: now,
            nextAttemptAt: null,
            lockedBy: null,
            lockUntil: null,
          },
          $push: historyPush({
            status: "missed",
            from: job.status,
            at: now,
            note: "draftBy passed",
          }),
        },
      );
      if (result.modifiedCount)
        missed.push({
          key: job.key,
          from: job.status,
          kind: job.kind || "slot",
        });
    }
    return missed;
  },

  async claimNext(now, owner, leaseUntil) {
    const job = await Job.findOneAndUpdate(
      {
        status: { $in: RUNNABLE },
        prepareAt: { $lte: now },
        draftBy: { $gt: now },
        $and: [
          lockFree(now),
          { $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
        ],
      },
      { $set: { lockedBy: owner, lockUntil: leaseUntil } },
      { sort: { draftBy: 1 }, returnDocument: "after" },
    ).lean();
    if (job && !job.startedAt) {
      await Job.updateOne(
        { _id: job._id, startedAt: null },
        { $set: { startedAt: now } },
      );
      job.startedAt = now;
    }
    return job;
  },

  async renewLease(id, owner, leaseUntil) {
    const result = await Job.updateOne(
      { _id: id, lockedBy: owner },
      { $set: { lockUntil: leaseUntil } },
    );
    return result.matchedCount === 1;
  },

  // Buffer fallback: the oldest finished spare job becomes "ready" for the
  // given slot (draftBy pushed out so it can be drafted now) and the slot job
  // records which spare filled it. Null when no spare is waiting or the slot
  // was already filled.
  async promoteBuffer({ slotKey, now, draftBy }) {
    const slot = await Job.findOneAndUpdate(
      { key: slotKey, kind: "slot", filledBy: null },
      { $set: { filledBy: "pending" } },
      { returnDocument: "after" },
    ).lean();
    if (!slot) return null;
    const spare = await Job.findOneAndUpdate(
      { kind: "buffer", status: "buffer", ...lockFree(now) },
      {
        $set: {
          status: "ready",
          prepareAt: now,
          draftBy,
          fillsSlot: slotKey,
          attempts: 0,
          nextAttemptAt: null,
        },
        $push: historyPush({
          status: "ready",
          from: "buffer",
          at: now,
          note: `fills ${slotKey}`,
        }),
      },
      { sort: { createdAt: 1 }, returnDocument: "after" },
    ).lean();
    await Job.updateOne(
      { key: slotKey, filledBy: "pending" },
      { $set: { filledBy: spare ? spare.key : null } },
    );
    return spare;
  },

  // Job fields a stage sets (topic, blog); only while the job is ours.
  async setJobFields({ id, owner, set }, session = null) {
    const result = await Job.updateOne(
      { _id: id, lockedBy: owner },
      { $set: set },
      { session },
    );
    return result.matchedCount === 1;
  },

  async release(id, owner) {
    await Job.updateOne(
      { _id: id, lockedBy: owner },
      { $set: { lockedBy: null, lockUntil: null } },
    );
  },

  async getOutputs(jobId) {
    const rows = await Output.find({ job: jobId }).select("stage data").lean();
    return Object.fromEntries(rows.map((row) => [row.stage, row.data]));
  },

  async saveOutput({ jobId, stage, data, asset, at }, session = null) {
    await Output.updateOne(
      { job: jobId, stage },
      { $set: { data, savedAt: at } },
      { upsert: true, session },
    );
    if (asset) {
      await Asset.updateOne(
        { job: jobId, kind: asset.kind },
        { $set: { ...asset, savedAt: at } },
        { upsert: true, session },
      );
    }
  },

  // Moves a job one step forward; false when the job is no longer in `from`
  // or no longer held by `owner` (the caller then rolls back).
  async transition({ id, owner, from, to, set = {}, at, terminal }, session) {
    const result = await Job.updateOne(
      { _id: id, status: from, lockedBy: owner },
      {
        $set: {
          ...set,
          status: to,
          attempts: 0,
          nextAttemptAt: null,
          lastError: null,
          ...(terminal ? { finishedAt: at } : {}),
        },
        $push: historyPush({ status: to, from, at }),
      },
      { session },
    );
    return result.modifiedCount === 1;
  },

  async recordFailure({
    id,
    owner,
    from,
    stage,
    attempts,
    nextAttemptAt,
    failed,
    error,
    at,
  }) {
    const status = failed ? `failed:${stage}` : from;
    const result = await Job.updateOne(
      { _id: id, status: from, lockedBy: owner },
      {
        $set: {
          status,
          attempts,
          nextAttemptAt,
          lastError: { stage, ...error, at },
          ...(failed ? { finishedAt: at } : {}),
        },
        $push: historyPush({
          status,
          from,
          stage,
          at,
          note: `${error.code}: ${error.message}`.slice(0, 500),
        }),
      },
    );
    return result.modifiedCount === 1;
  },
});
