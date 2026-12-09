import ContentJob from "../models/content/contentJob.js";
import ContentOutput from "../models/content/contentOutput.js";
import ContentAsset from "../models/content/contentAsset.js";
import ScheduledJobModel from "../models/crm/scheduledJob.js";
import { BoardError, jobView } from "./board.js";
import { CONTENT_SCHEDULER_KEY } from "./schedulerSync.js";
import { RUNNABLE, STEPS } from "./statuses.js";

// Staff actions on one content job from the CRM slot board (phase 6): full
// detail, retry/resume, skip, run now, and "check now" for the watchdog.
//
// Every write is conditional on the status the CRM saw and on the job not
// being leased by a worker, so an action never races the dispatcher: if the
// job moved in the meantime the action is refused with JOB_CHANGED and the
// board simply refreshes. Nothing here publishes or creates a blog.

const HOUR = 60 * 60 * 1000;
// A retried job whose deadline has passed (or is about to) gets this long.
export const RETRY_WINDOW_MS = 2 * HOUR;
const MIN_LEFT_MS = 30 * 60 * 1000;
const HISTORY_LIMIT = 50;

export const RUNNABLE_SCHEDULED_JOBS = Object.freeze({
  dispatcher: CONTENT_SCHEDULER_KEY,
  watchdog: "content-watchdog",
});

const lockFree = (now) => ({
  $or: [{ lockUntil: null }, { lockUntil: { $lt: now } }],
});

const historyPush = (entry) => ({
  history: { $each: [entry], $slice: -HISTORY_LIMIT },
});

const byWhom = (actor) => (actor ? ` by ${String(actor).slice(0, 80)}` : "");

// Where a retry starts again. A failed validation re-runs from the article
// (validating the same content again would fail the same way); other
// failures repeat the step that failed. Missed/skipped jobs resume where
// they stopped.
export const resumeStatusFor = (job) => {
  if (job.status === "failed:validate") return "planned";
  if (job.status.startsWith("failed:")) {
    const stage = job.status.slice("failed:".length);
    const step = STEPS.find((s) => s.stages.includes(stage));
    return step ? step.from : "planned";
  }
  const last = [...(job.history || [])]
    .reverse()
    .find((entry) => entry.status === job.status);
  return last?.from && RUNNABLE.includes(last.from) ? last.from : "planned";
};

export const canRetry = (job) =>
  (job.status.startsWith("failed:") ||
    job.status === "missed" ||
    job.status === "skipped") &&
  !job.filledBy;

// Slot jobs can be skipped; Image studio jobs cancelled while they wait.
export const canSkip = (job) =>
  ["slot", "studio"].includes(job.kind || "slot") &&
  RUNNABLE.includes(job.status);

export const canRunNow = (job) => RUNNABLE.includes(job.status);

export const retryUpdate = (job, now, actor) => {
  const to = resumeStatusFor(job);
  const draftBy = new Date(job.draftBy);
  const extend = draftBy.getTime() - now.getTime() < MIN_LEFT_MS;
  return {
    filter: {
      _id: job._id,
      status: job.status,
      filledBy: null,
      ...lockFree(now),
    },
    update: {
      $set: {
        status: to,
        attempts: 0,
        nextAttemptAt: null,
        lastError: null,
        finishedAt: null,
        ...(new Date(job.prepareAt) > now ? {} : { prepareAt: now }),
        ...(extend
          ? { draftBy: new Date(now.getTime() + RETRY_WINDOW_MS) }
          : {}),
      },
      $push: historyPush({
        status: to,
        from: job.status,
        at: now,
        note: `${job.status === "skipped" ? "resumed" : "retried"}${byWhom(actor)}${extend ? "; deadline moved 2 h ahead" : ""}`,
      }),
    },
    to,
    extended: extend,
  };
};

export const skipUpdate = (job, now, actor) => ({
  filter: { _id: job._id, status: job.status, ...lockFree(now) },
  update: {
    $set: {
      status: "skipped",
      nextAttemptAt: null,
      finishedAt: now,
    },
    $push: historyPush({
      status: "skipped",
      from: job.status,
      at: now,
      note: `skipped${byWhom(actor)}`,
    }),
  },
});

export const runNowUpdate = (job, now, actor) => ({
  filter: { _id: job._id, status: job.status, ...lockFree(now) },
  update: {
    $set: {
      nextAttemptAt: null,
      ...(new Date(job.prepareAt) > now ? { prepareAt: now } : {}),
    },
    $push: historyPush({
      status: job.status,
      from: job.status,
      at: now,
      note: `run now${byWhom(actor)}`,
    }),
  },
});

const DETAIL_HISTORY = HISTORY_LIMIT;

// Everything the CRM detail panel shows for one job.
export const jobDetail = (job, outputs = {}, assets = {}) => {
  const view = jobView(job, outputs, assets);
  const { plan, write, image, brand, validate, draft } = outputs;
  const blog = write?.blog || null;
  return {
    ...view,
    history: (job.history || []).slice(-DETAIL_HISTORY).map((entry) => ({
      status: entry.status,
      from: entry.from || null,
      stage: entry.stage || null,
      note: entry.note || null,
      at: entry.at ? new Date(entry.at).toISOString() : null,
    })),
    actions: {
      retry: canRetry(job),
      skip: canSkip(job),
      runNow: canRunNow(job),
    },
    plan: plan
      ? {
          title: plan.title || null,
          keyword: plan.keyword || null,
          cluster: plan.cluster || null,
          avoidTitles: plan.avoidTitles || [],
          notes: plan.notes || [],
        }
      : null,
    article: blog
      ? {
          title: blog.title || null,
          slug: blog.slug || null,
          shortDescription: blog.shortDescription || null,
          summary: blog.summary || null,
          html: blog.description || "",
          keywords: blog.keywords || [],
          keyphrases: blog.keyphrases || [],
          tags: blog.tags || [],
          keyHighlights: blog.keyHighlights || [],
          imageAlt: blog.titleImageAlt || null,
          primaryKeyword: write.primaryKeyword || null,
          model: write.model || null,
          usage: write.usage || null,
          wordCount: write.wordCount ?? null,
          notes: write.notes || [],
        }
      : null,
    image: image
      ? {
          provider: image.provider || null,
          model: image.model || null,
          tried: image.tried || [],
          url: image.url || null,
        }
      : null,
    banner: brand
      ? {
          url: brand.url || null,
          width: brand.width ?? null,
          height: brand.height ?? null,
          bytes: brand.bytes ?? null,
          quality: brand.quality ?? null,
        }
      : null,
    checks: validate
      ? { checks: validate.checks || [], warnings: validate.warnings || [] }
      : null,
    draft: draft
      ? {
          blogId: draft.blogId || null,
          slug: draft.slug || null,
          status: draft.status || null,
          adminUrl: draft.adminUrl || null,
          imageUrl: draft.imageUrl || null,
        }
      : null,
  };
};

// The scheduler records who started a run as an admin user id
// (ScheduledJobRun.triggeredBy is an ObjectId). Anything else (a name or an
// email) is left out: passing one made the run record fail after the job
// was already locked, leaving the blog job "running" for its whole timeout.
export const triggeredByOf = (userId) =>
  userId && /^[a-f0-9]{24}$/i.test(String(userId)) ? userId : undefined;

export const runScheduledJobDefault = async (
  key,
  userId,
  ScheduledJob = ScheduledJobModel,
) => {
  const job = await ScheduledJob.findOne({ key }).select("_id").lean();
  if (!job) return { started: false, reason: "not_created" };
  const { runJobNow, JobBusyError } =
    await import("../services/scheduler/index.js");
  try {
    await runJobNow(job._id, triggeredByOf(userId));
    return { started: true };
  } catch (error) {
    if (error instanceof JobBusyError)
      return { started: false, reason: "already_running" };
    throw error;
  }
};

export const createJobActions = ({
  Job = ContentJob,
  Output = ContentOutput,
  Asset = ContentAsset,
  ScheduledJob = ScheduledJobModel,
  settingsService,
  runScheduledJob = (key, by) => runScheduledJobDefault(key, by, ScheduledJob),
  clock = Date.now,
} = {}) => {
  const load = async (key) => {
    const job = await Job.findOne({ key: String(key || "") }).lean();
    if (!job) throw new BoardError("JOB_NOT_FOUND", "No such job", 404);
    return job;
  };

  // The status the CRM saw must still be the current one.
  const expect = (job, seenStatus) => {
    if (seenStatus && seenStatus !== job.status)
      throw new BoardError(
        "JOB_CHANGED",
        `The job is now "${job.status}". Refresh and try again.`,
        409,
      );
  };

  const leased = (job, now) =>
    Boolean(job.lockUntil && new Date(job.lockUntil) > now);

  const apply = async (job, { filter, update }) => {
    const result = await Job.updateOne(filter, update);
    if (!result?.modifiedCount)
      throw new BoardError(
        "JOB_CHANGED",
        "The job changed while you were acting on it. Refresh and try again.",
        409,
      );
  };

  const kickDispatcher = async (userId) => {
    try {
      return await runScheduledJob(CONTENT_SCHEDULER_KEY, userId);
    } catch (error) {
      return { started: false, reason: String(error?.message || error) };
    }
  };

  const requireEnabled = async () => {
    const settings = await settingsService.getContentSettings();
    if (!settings.enabled)
      throw new BoardError(
        "AUTOMATION_OFF",
        "Automation is off. Turn it on in Content Automation → Settings first.",
        409,
      );
  };

  const fresh = async (job) => {
    const next = await Job.findOne({ _id: job._id }).lean();
    return jobView(next || job);
  };

  return {
    async detail(key) {
      const job = await load(key);
      const [outputs, assets] = await Promise.all([
        Output.find({ job: job._id }).select("-data.embedding").lean(),
        Asset.find({ job: job._id }).select("job kind url").lean(),
      ]);
      const byStage = Object.fromEntries(outputs.map((o) => [o.stage, o.data]));
      const byKind = Object.fromEntries(assets.map((a) => [a.kind, a]));
      return jobDetail(job, byStage, byKind);
    },

    async retry(key, { seenStatus, actor, userId } = {}) {
      await requireEnabled();
      const now = new Date(clock());
      const job = await load(key);
      expect(job, seenStatus);
      if (job.filledBy)
        throw new BoardError(
          "ALREADY_FILLED",
          `A spare post (${job.filledBy}) already took this slot's place.`,
          409,
        );
      if (!canRetry(job))
        throw new BoardError(
          "NOT_RETRYABLE",
          `A job at "${job.status}" can't be retried.`,
          409,
        );
      if (leased(job, now))
        throw new BoardError("JOB_RUNNING", "The job is running now.", 409);
      const plan = retryUpdate(job, now, actor);
      await apply(job, plan);
      const run = await kickDispatcher(userId);
      return {
        job: await fresh(job),
        resumedAt: plan.to,
        deadlineMoved: plan.extended,
        run,
      };
    },

    async skip(key, { seenStatus, actor } = {}) {
      const now = new Date(clock());
      const job = await load(key);
      expect(job, seenStatus);
      if (!canSkip(job))
        throw new BoardError(
          "NOT_SKIPPABLE",
          `A job at "${job.status}" can't be skipped.`,
          409,
        );
      if (leased(job, now))
        throw new BoardError(
          "JOB_RUNNING",
          "The job is running now. Try again in a few minutes.",
          409,
        );
      await apply(job, skipUpdate(job, now, actor));
      return { job: await fresh(job) };
    },

    async runNow(key, { seenStatus, actor, userId } = {}) {
      await requireEnabled();
      const now = new Date(clock());
      const job = await load(key);
      expect(job, seenStatus);
      if (!canRunNow(job))
        throw new BoardError(
          "NOT_RUNNABLE",
          `A job at "${job.status}" has nothing left to run.`,
          409,
        );
      if (!leased(job, now)) await apply(job, runNowUpdate(job, now, actor));
      const run = await kickDispatcher(userId);
      return { job: await fresh(job), run };
    },

    // "Check now" for the watchdog (and the blog job itself).
    async runScheduled(name, { userId } = {}) {
      const key = Object.hasOwn(RUNNABLE_SCHEDULED_JOBS, name)
        ? RUNNABLE_SCHEDULED_JOBS[name]
        : null;
      if (!key) throw new BoardError("UNKNOWN_JOB", "Unknown job", 404);
      return runScheduledJob(key, userId);
    },
  };
};
