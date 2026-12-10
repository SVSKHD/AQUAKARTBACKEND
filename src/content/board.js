import ContentJob from "../models/content/contentJob.js";
import ContentOutput from "../models/content/contentOutput.js";
import ContentAsset from "../models/content/contentAsset.js";
import ContentWatchdog from "../models/content/contentWatchdog.js";
import ScheduledJobModel from "../models/crm/scheduledJob.js";
import { readWatchdogStatus } from "./watchdog.js";
import { CONTENT_SCHEDULER_KEY } from "./schedulerSync.js";
import { localDate } from "./lib/time.js";
import { MAX_ATTEMPTS, RUNNABLE, STEPS } from "./statuses.js";
import { slotPlan } from "./channels/blog/topicMix.js";

// Read-only view of the queue for the CRM slot board: one day's slot jobs
// plus the spare (buffer) posts, with a short summary of what each step
// produced. Never changes anything.

const WATCHDOG_JOB_KEY = "content-watchdog";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HISTORY_SHOWN = 10;
const FLOW = ["planned", ...STEPS.map((step) => step.to)];

export class BoardError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const iso = (value) => (value ? new Date(value).toISOString() : null);

// 0-5 along planned → drafted; failures keep the step they reached.
const progressOf = (job) => {
  const index = FLOW.indexOf(job.status);
  if (index >= 0) return index;
  const last = [...(job.history || [])]
    .reverse()
    .find((entry) => FLOW.includes(entry.status));
  return last ? FLOW.indexOf(last.status) : 0;
};

export const jobView = (job, outputs = {}, assets = {}) => {
  const write = outputs.write || {};
  const draft = outputs.draft || {};
  return {
    id: String(job._id),
    key: job.key,
    kind: job.kind || "slot",
    date: job.date,
    slot: job.slot,
    // Festival greeting jobs: which festival.
    festival: job.festival?.name || null,
    status: job.status,
    progress: progressOf(job),
    steps: FLOW.length - 1,
    active: RUNNABLE.includes(job.status),
    running: Boolean(job.lockUntil && new Date(job.lockUntil) > new Date()),
    prepareAt: iso(job.prepareAt),
    draftBy: iso(job.draftBy),
    startedAt: iso(job.startedAt),
    finishedAt: iso(job.finishedAt),
    attempts: job.attempts || 0,
    maxAttempts: MAX_ATTEMPTS,
    nextAttemptAt: iso(job.nextAttemptAt),
    lastError: job.lastError
      ? {
          stage: job.lastError.stage || null,
          code: job.lastError.code || null,
          message: job.lastError.message || "",
          at: iso(job.lastError.at),
        }
      : null,
    topic: outputs.plan?.title || null,
    // Topic mix focus the plan used (null: no mix or any-topic fallback).
    focus: outputs.plan?.focus || null,
    title: write.blog?.title || null,
    slug: draft.slug || write.blog?.slug || null,
    wordCount: write.wordCount ?? null,
    warnings: [
      ...(write.warnings || []),
      ...(outputs.validate?.warnings || []),
    ].slice(0, 10),
    imageProvider: outputs.image?.provider || null,
    rawImageUrl: assets.raw?.url || null,
    bannerUrl: assets.branded?.url || null,
    blogId: draft.blogId || (job.blog ? String(job.blog) : null),
    adminUrl: draft.adminUrl || null,
    // Instagram jobs: the social draft waiting in CRM → Social Posts.
    socialPostId: draft.postId || null,
    sourceJob: job.sourceJob || null,
    fillsSlot: job.fillsSlot || null,
    filledBy: job.filledBy && job.filledBy !== "pending" ? job.filledBy : null,
    history: (job.history || []).slice(-HISTORY_SHOWN).map((entry) => ({
      status: entry.status,
      from: entry.from || null,
      stage: entry.stage || null,
      note: entry.note || null,
      at: iso(entry.at),
    })),
  };
};

const OUTPUT_FIELDS = [
  "job",
  "stage",
  "data.title",
  "data.blog.title",
  "data.blog.slug",
  "data.wordCount",
  "data.warnings",
  "data.provider",
  "data.blogId",
  "data.slug",
  "data.adminUrl",
  "data.postId",
].join(" ");

export const createContentBoard = ({
  Job = ContentJob,
  Output = ContentOutput,
  Asset = ContentAsset,
  ScheduledJob = ScheduledJobModel,
  State = ContentWatchdog,
  settingsService,
  clock = Date.now,
}) => ({
  async list({ date } = {}) {
    if (date !== undefined && !DATE.test(String(date)))
      throw new BoardError("INVALID_DATE", "date must be YYYY-MM-DD");
    const settings = await settingsService.getContentSettings();
    const day = date || localDate(clock(), settings.timezone);

    const jobs = await Job.find({
      $or: [
        { kind: { $nin: ["buffer", "banner"] }, date: day },
        // Banners for existing drafts: the day's, plus any still running.
        { kind: "banner", date: day },
        { kind: "banner", status: { $in: RUNNABLE } },
        // Festival greetings are made days before their date: show them
        // while they run.
        { kind: "social", status: { $in: RUNNABLE } },
        { kind: "buffer", status: { $in: ["buffer", ...RUNNABLE] } },
        // Spares drafted for one of this day's slots.
        { kind: "buffer", fillsSlot: { $regex: `^${day}:` } },
      ],
    })
      .sort({ prepareAt: 1, createdAt: 1 })
      .lean();
    const ids = jobs.map((job) => job._id);
    const [outputs, assets] = ids.length
      ? await Promise.all([
          Output.find({ job: { $in: ids } })
            .select(OUTPUT_FIELDS)
            .lean(),
          Asset.find({ job: { $in: ids } })
            .select("job kind url")
            .lean(),
        ])
      : [[], []];

    const group = (rows, keyField) => {
      const byJob = new Map();
      for (const row of rows) {
        const id = String(row.job);
        if (!byJob.has(id)) byJob.set(id, {});
        byJob.get(id)[row[keyField]] = keyField === "stage" ? row.data : row;
      }
      return byJob;
    };
    const outputsByJob = group(outputs, "stage");
    const assetsByJob = group(assets, "kind");
    const views = jobs.map((job) =>
      jobView(
        job,
        outputsByJob.get(String(job._id)),
        assetsByJob.get(String(job._id)),
      ),
    );

    // Health strip: is the blog job running, and what the watchdog saw.
    const scheduled = (key) =>
      ScheduledJob.findOne({ key })
        .select("enabled lastRunAt lastStatus lastError nextRunAt")
        .lean()
        .catch(() => null);
    const [dispatcher, watchdogJob, watchdog] = await Promise.all([
      scheduled(CONTENT_SCHEDULER_KEY),
      scheduled(WATCHDOG_JOB_KEY),
      readWatchdogStatus(State).catch(() => null),
    ]);
    const scheduledView = (job) =>
      job
        ? {
            enabled: Boolean(job.enabled),
            lastRunAt: iso(job.lastRunAt),
            lastStatus: job.lastStatus || null,
            lastError: job.lastError || null,
            nextRunAt: iso(job.nextRunAt),
          }
        : null;

    return {
      date: day,
      health: {
        dispatcher: scheduledView(dispatcher),
        watchdogJob: scheduledView(watchdogJob),
        watchdog: watchdog
          ? {
              checkedAt: watchdog.checkedAt || null,
              findings: (watchdog.findings || []).map((f) => ({
                key: f.key,
                level: f.level,
                message: f.message,
              })),
              storage: watchdog.storage
                ? {
                    checkedAt: watchdog.storage.checkedAt || null,
                    cloudinaryPercent:
                      typeof watchdog.storage.cloudinaryPercent === "number"
                        ? watchdog.storage.cloudinaryPercent
                        : null,
                    diskFreeBytes:
                      typeof watchdog.storage.diskFreeBytes === "number"
                        ? watchdog.storage.diskFreeBytes
                        : null,
                  }
                : null,
            }
          : null,
      },
      timezone: settings.timezone,
      enabled: settings.enabled,
      slots: settings.slots,
      // Topic mix: each focus with its share, and the focus per slot.
      topicMix:
        settings.topicMix?.enabled === true
          ? {
              groups: settings.topicMix.groups.map((g) => ({
                id: g.id,
                label: g.label,
                weight: g.weight,
              })),
              plan: slotPlan(settings),
            }
          : null,
      jobs: views.filter((job) => job.kind === "slot"),
      banners: { jobs: views.filter((job) => job.kind === "banner") },
      social: { jobs: views.filter((job) => job.kind === "social") },
      buffer: {
        target: settings.bufferTarget,
        ready: views.filter((j) => j.kind === "buffer" && j.status === "buffer")
          .length,
        jobs: views.filter((job) => job.kind === "buffer"),
      },
      generatedAt: new Date(clock()).toISOString(),
    };
  },
});
