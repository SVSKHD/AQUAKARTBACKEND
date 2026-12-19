import { copyForStage } from "../../src/content/runner.js";
import { RUNNABLE } from "../../src/content/statuses.js";

// In-memory content queue store with the same rules as
// src/content/queue/mongoStore.js (conditional writes, leases, upserts).
// `failTransitionOnce` simulates losing the job mid-commit.

const time = (value) => (value == null ? null : new Date(value).getTime());
const lockFree = (job, now) =>
  job.lockUntil == null || time(job.lockUntil) < time(now);
const untouched = (job, now) =>
  job.kind === "slot" &&
  job.status === "planned" &&
  job.startedAt == null &&
  job.timesPinned !== true &&
  lockFree(job, now);

export const createMemoryStore = () => {
  const jobs = [];
  const outputs = new Map(); // `${jobId}:${stage}` -> data
  const assets = new Map();
  let nextId = 1;
  const calls = { transactions: 0, rolledBack: 0 };
  const find = (id) => jobs.find((job) => String(job._id) === String(id));

  const store = {
    jobs,
    outputs,
    assets,
    calls,
    failTransitionOnce: false,

    async withTransaction(fn) {
      calls.transactions += 1;
      const snapshot = {
        jobs: copyForStage(jobs),
        outputs: new Map(outputs),
        assets: new Map(assets),
      };
      try {
        return await fn({ session: true });
      } catch (error) {
        calls.rolledBack += 1;
        jobs.splice(0, jobs.length, ...snapshot.jobs);
        outputs.clear();
        snapshot.outputs.forEach((v, k) => outputs.set(k, v));
        assets.clear();
        snapshot.assets.forEach((v, k) => assets.set(k, v));
        throw error;
      }
    },

    async ensureSlotJob(job, now) {
      if (jobs.some((row) => row.date === job.date && row.slot === job.slot))
        return { created: false };
      jobs.push({
        _id: `job${nextId++}`,
        attempts: 0,
        nextAttemptAt: null,
        lastError: null,
        lockedBy: null,
        lockUntil: null,
        startedAt: null,
        finishedAt: null,
        ...job,
        status: "planned",
        history: [{ status: "planned", at: now }],
      });
      return { created: true };
    },

    async rescheduleUntouched(key, fields, now) {
      const job = jobs.find((row) => row.key === key);
      if (!job || !untouched(job, now)) return 0;
      const same =
        time(job.prepareAt) === time(fields.prepareAt) &&
        time(job.draftBy) === time(fields.draftBy) &&
        job.timezone === fields.timezone;
      if (same) return 0;
      Object.assign(job, fields);
      return 1;
    },

    async removeUntouched({ fromDate, keepKeys = [] }, now) {
      const before = jobs.length;
      for (let i = jobs.length - 1; i >= 0; i -= 1) {
        const job = jobs[i];
        if (
          untouched(job, now) &&
          job.date >= fromDate &&
          !keepKeys.includes(job.key)
        )
          jobs.splice(i, 1);
      }
      return before - jobs.length;
    },

    async markMissed(now) {
      const missed = [];
      for (const job of jobs) {
        if (
          RUNNABLE.includes(job.status) &&
          time(job.draftBy) <= time(now) &&
          lockFree(job, now)
        ) {
          missed.push({ key: job.key, from: job.status, kind: job.kind });
          job.history.push({ status: "missed", from: job.status, at: now });
          Object.assign(job, {
            status: "missed",
            finishedAt: now,
            nextAttemptAt: null,
            lockedBy: null,
            lockUntil: null,
          });
        }
      }
      return missed;
    },

    async claimNext(now, owner, leaseUntil) {
      const due = jobs
        .filter(
          (job) =>
            RUNNABLE.includes(job.status) &&
            time(job.prepareAt) <= time(now) &&
            time(job.draftBy) > time(now) &&
            lockFree(job, now) &&
            (job.nextAttemptAt == null || time(job.nextAttemptAt) <= time(now)),
        )
        .sort((a, b) => time(a.draftBy) - time(b.draftBy));
      const job = due[0];
      if (!job) return null;
      Object.assign(job, { lockedBy: owner, lockUntil: leaseUntil });
      if (!job.startedAt) job.startedAt = now;
      return copyForStage(job);
    },

    async renewLease(id, owner, leaseUntil) {
      const job = find(id);
      if (!job || job.lockedBy !== owner) return false;
      job.lockUntil = leaseUntil;
      return true;
    },

    async promoteBuffer({ slotKey, now, draftBy }) {
      const slot = jobs.find((j) => j.key === slotKey && j.kind === "slot");
      if (!slot || slot.filledBy) return null;
      const spare = jobs
        .filter(
          (j) =>
            j.kind === "buffer" && j.status === "buffer" && lockFree(j, now),
        )
        .sort((a, b) => time(a.createdAt) - time(b.createdAt))[0];
      if (!spare) return null;
      Object.assign(spare, {
        status: "ready",
        prepareAt: now,
        draftBy,
        fillsSlot: slotKey,
        attempts: 0,
        nextAttemptAt: null,
      });
      spare.history.push({ status: "ready", from: "buffer", at: now });
      slot.filledBy = spare.key;
      return copyForStage(spare);
    },

    async setJobFields({ id, owner, set }) {
      const job = find(id);
      if (!job || job.lockedBy !== owner) return false;
      Object.assign(job, set);
      return true;
    },

    async release(id, owner) {
      const job = find(id);
      if (job && job.lockedBy === owner)
        Object.assign(job, { lockedBy: null, lockUntil: null });
    },

    async getOutputs(jobId) {
      const result = {};
      for (const [key, data] of outputs) {
        const [id, stage] = key.split(":");
        if (id === jobId) result[stage] = copyForStage(data);
      }
      return result;
    },

    async saveOutput({ jobId, stage, data, asset }) {
      outputs.set(`${jobId}:${stage}`, copyForStage(data));
      if (asset) assets.set(`${jobId}:${asset.kind}`, copyForStage(asset));
    },

    async transition({ id, owner, from, to, set = {}, at, terminal }) {
      if (store.failTransitionOnce) {
        store.failTransitionOnce = false;
        return false;
      }
      const job = find(id);
      if (!job || job.status !== from || job.lockedBy !== owner) return false;
      Object.assign(job, set, {
        status: to,
        attempts: 0,
        nextAttemptAt: null,
        lastError: null,
        ...(terminal ? { finishedAt: at } : {}),
      });
      job.history.push({ status: to, from, at });
      return true;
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
      const job = find(id);
      if (!job || job.status !== from || job.lockedBy !== owner) return false;
      const status = failed ? `failed:${stage}` : from;
      Object.assign(job, {
        status,
        attempts,
        nextAttemptAt,
        lastError: { stage, ...error, at },
        ...(failed ? { finishedAt: at } : {}),
      });
      job.history.push({ status, from, stage, at });
      return true;
    },
  };
  return store;
};

export const fixedSettings = (overrides = {}) => ({
  enabled: true,
  timezone: "Asia/Kolkata",
  slots: [
    { name: "morning", prepareAt: "05:00", draftBy: "08:00" },
    { name: "afternoon", prepareAt: "09:00", draftBy: "12:00" },
    { name: "evening", prepareAt: "14:00", draftBy: "17:00" },
  ],
  ...overrides,
});

export const quietLog = { error() {}, warn() {}, log() {} };

// Stage handlers that succeed and record each call.
export const okStages = (calls = []) =>
  Object.fromEntries(
    ["plan", "write", "image", "brand", "validate", "draft"].map((stage) => [
      stage,
      async ({ job }) => {
        calls.push(`${job.key}:${stage}`);
        if (stage === "draft")
          return { output: { blogId: "blog1" }, job: { blog: "blog1" } };
        if (stage === "image" || stage === "brand")
          return {
            output: { stage },
            asset: {
              kind: stage === "image" ? "raw" : "branded",
              mimeType: "image/webp",
            },
          };
        return { output: { stage } };
      },
    ]),
  );
