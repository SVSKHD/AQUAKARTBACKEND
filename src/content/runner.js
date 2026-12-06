import { LIMITS, withTimeout } from "./lib/timeout.js";
import { MAX_ATTEMPTS, STEPS, retryDelayMs } from "./statuses.js";

// Runs one claimed job forward, step by step, until it is drafted, has to
// wait (retry backoff, a stage not built yet, shutdown, draftBy reached) or
// fails for good. For each step:
// - every stage runs with its own time limit and an AbortSignal
// - intermediate stage outputs are saved as they finish (upserts)
// - the step's last output and the status move are written in one
//   transaction, conditional on the job still being ours and in `from`
// A stage that already has a saved output is never run again, so a crash or
// restart resumes where it stopped instead of paying for the work twice.
//
// The runner has no publish path: the last step is "draft", and stage
// handlers only receive what the dispatcher passes in `deps`.

const JOB_FIELDS = new Set(["topic", "blog"]);

class LeaseLostError extends Error {}

// Copy handed to each stage so it can't change the runner's state.
// structuredClone can't be used: it turns a MongoDB ObjectId into a plain
// { i0, i1, i2, i3 } object, which Mongoose then refuses as an id
// (CastError at path "reservedBy"). ObjectIds and other BSON values are
// immutable, so they are shared as they are.
export const copyForStage = (value) => {
  if (value === null || typeof value !== "object") return value;
  if (value._bsontype) return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return value.slice();
  if (Array.isArray(value)) return value.map(copyForStage);
  const out = {};
  for (const [key, item] of Object.entries(value))
    out[key] = copyForStage(item);
  return out;
};

const clip = (value, max = 1000) => String(value ?? "").slice(0, max);

const describeError = (error) => ({
  code: clip(error?.code || error?.name || "STAGE_ERROR", 60),
  message: clip(error?.message || error),
});

const normalizeResult = (stage, value) => {
  if (!value || typeof value !== "object" || value.output === undefined) {
    const error = new Error(`Stage "${stage}" returned no output`);
    error.code = "INVALID_STAGE_RESULT";
    throw error;
  }
  const job = Object.fromEntries(
    Object.entries(value.job || {}).filter(([key]) => JOB_FIELDS.has(key)),
  );
  return { output: value.output, asset: value.asset || null, job };
};

export const runContentJob = async (
  claimed,
  {
    store,
    channel,
    settings,
    owner,
    clock = Date.now,
    signal,
    leaseMs = LIMITS.job + 60 * 1000,
    deps = {},
    log = console,
  },
) => {
  let job = { ...claimed };
  const outputs = await store.getOutputs(job._id);
  const advanced = [];
  const result = (outcome, extra = {}) => ({
    key: job.key,
    from: claimed.status,
    status: job.status,
    kind: job.kind || "slot",
    ...(job.blog ? { blog: String(job.blog) } : {}),
    ...(job.fillsSlot ? { fillsSlot: job.fillsSlot } : {}),
    advanced,
    outcome,
    ...extra,
  });

  const fail = async (stage, error) => {
    const at = new Date(clock());
    if (signal?.aborted) return result("stopped", { stage });
    const attempts = (job.attempts || 0) + 1;
    const failed = error?.retryable === false || attempts >= MAX_ATTEMPTS;
    const nextAttemptAt = failed
      ? null
      : new Date(at.getTime() + retryDelayMs(attempts));
    const details = describeError(error);
    log.error?.(
      JSON.stringify({
        scope: "content-automation",
        event: failed ? "stage_failed" : "stage_retry",
        job: job.key,
        stage,
        attempts,
        ...details,
      }),
    );
    const recorded = await store.recordFailure({
      id: job._id,
      owner,
      from: job.status,
      stage,
      attempts,
      nextAttemptAt,
      failed,
      error: details,
      at,
    });
    if (!recorded) return result("lease_lost", { stage });
    if (failed) job = { ...job, status: `failed:${stage}` };
    return result(failed ? "failed" : "retry", {
      stage,
      attempts,
      nextAttemptAt,
      error: details,
    });
  };

  try {
    for (;;) {
      if (signal?.aborted) return result("stopped");
      if (clock() >= new Date(job.draftBy).getTime()) return result("deadline");
      const step = STEPS.find((candidate) => candidate.from === job.status);
      if (!step) return result("done");

      // A spare (buffer) job is finished but not drafted: it waits as
      // "buffer" until it fills a lost slot (then fillsSlot is set).
      if (job.kind === "buffer" && !job.fillsSlot && step.from === "ready") {
        const at = new Date(clock());
        const moved = await store.transition({
          id: job._id,
          owner,
          from: "ready",
          to: "buffer",
          at,
          terminal: false,
        });
        if (!moved) return result("lease_lost");
        job = { ...job, status: "buffer" };
        advanced.push("buffer");
        try {
          await channel.onBuffered?.({ job, outputs, deps });
        } catch (error) {
          log.error?.(
            `content-automation: onBuffered failed for ${job.key}:`,
            error?.message,
          );
        }
        return result("done");
      }

      let committed = false;
      for (const [index, stage] of step.stages.entries()) {
        const last = index === step.stages.length - 1;
        let produced;
        if (outputs[stage] !== undefined) {
          if (!last) continue;
          // Saved before a crash, status not moved yet: just commit it.
          produced = {
            output: outputs[stage],
            asset: null,
            job: {},
            reused: true,
          };
        } else {
          const handler = channel.stages?.[stage];
          if (typeof handler !== "function")
            return result("waiting", { stage });
          if (signal?.aborted) return result("stopped", { stage });

          const limit = LIMITS.stage[stage] || LIMITS.internal;
          const now = clock();
          const held = await store.renewLease(
            job._id,
            owner,
            new Date(now + leaseMs),
          );
          if (!held) return result("lease_lost", { stage });
          const stageSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(limit)])
            : AbortSignal.timeout(limit);
          try {
            produced = normalizeResult(
              stage,
              await withTimeout(
                Promise.resolve().then(() =>
                  handler({
                    job: copyForStage(job),
                    stage,
                    outputs: copyForStage(outputs),
                    settings,
                    signal: stageSignal,
                    deps,
                  }),
                ),
                limit,
                `stage ${stage}`,
              ),
            );
          } catch (error) {
            return await fail(stage, error);
          }
        }

        const at = new Date(clock());
        if (!last) {
          try {
            await store.withTransaction(async (session) => {
              await store.saveOutput(
                {
                  jobId: job._id,
                  stage,
                  data: produced.output,
                  asset: produced.asset,
                  at,
                },
                session,
              );
              if (
                Object.keys(produced.job).length &&
                !(await store.setJobFields(
                  { id: job._id, owner, set: produced.job },
                  session,
                ))
              )
                throw new LeaseLostError();
            });
          } catch (error) {
            if (error instanceof LeaseLostError)
              return result("lease_lost", { stage });
            throw error;
          }
          outputs[stage] = produced.output;
          job = { ...job, ...produced.job };
          continue;
        }

        try {
          await store.withTransaction(async (session) => {
            if (!produced.reused) {
              await store.saveOutput(
                {
                  jobId: job._id,
                  stage,
                  data: produced.output,
                  asset: produced.asset,
                  at,
                },
                session,
              );
            }
            const moved = await store.transition(
              {
                id: job._id,
                owner,
                from: step.from,
                to: step.to,
                set: produced.job,
                at,
                terminal: !STEPS.some((next) => next.from === step.to),
              },
              session,
            );
            if (!moved) throw new LeaseLostError();
          });
        } catch (error) {
          if (error instanceof LeaseLostError)
            return result("lease_lost", { stage });
          throw error;
        }
        outputs[stage] = produced.output;
        job = { ...job, ...produced.job, status: step.to, attempts: 0 };
        advanced.push(step.to);
        committed = true;
      }
      if (!committed) return result("waiting");
    }
  } finally {
    try {
      await store.release(job._id, owner);
    } catch (error) {
      log.error?.(
        `content-automation: could not release ${job.key}:`,
        error?.message,
      );
    }
  }
};
