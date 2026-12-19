import ContentJob from "../models/content/contentJob.js";
import ContentOutput from "../models/content/contentOutput.js";
import { BoardError, jobView } from "./board.js";
import { canRetry, canRunNow, canSkip } from "./jobActions.js";
import { CONTENT_SCHEDULER_KEY } from "./schedulerSync.js";
import { localDate } from "./lib/time.js";
import { RUNNABLE, jobKey } from "./statuses.js";

// Image studio (CRM → Blog Automation → Image studio). Staff press
// "Generate" with a topic or a blog; one instagram_studio job is queued and
// the normal blog job runs it: Claude writes the concept, OpenAI GPT Image
// makes the photo from that same scene, the real logo goes on top and it
// ends as an Instagram DRAFT waiting for approval. Nothing here publishes.
//
// Queue: list newest first; failed jobs use the normal Retry (a paid
// picture already made is reused, not bought again); "Requeue" makes a NEW
// job from a finished one, either with the same concept (new picture only)
// or a new concept (Claude and a new picture). Every new job is one paid
// picture, inside the image budget and daily limit.

export const STUDIO_WINDOW_MS = 3 * 60 * 60 * 1000;
export const MAX_STUDIO_QUEUED = 5;
export const STUDIO_SIZE = "1024x1024";
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const BLOG_ID = /^[a-f\d]{24}$/i;
const MAX_TOPIC = 300;
const MAX_NOTE = 500;
export const REQUEUE_MODES = Object.freeze(["same_concept", "new_concept"]);

const iso = (value) => (value ? new Date(value).toISOString() : null);
const text = (value, max) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const mongoJobs = ({ Job = ContentJob, Output = ContentOutput } = {}) => ({
  findJob: (key) => Job.findOne({ key: String(key) }).lean(),
  listJobs: (limit) =>
    Job.find({ kind: "studio" }).sort({ createdAt: -1 }).limit(limit).lean(),
  countQueued: () =>
    Job.countDocuments({ kind: "studio", status: { $in: RUNNABLE } }),
  async outputsFor(ids) {
    if (!ids.length) return new Map();
    const rows = await Output.find({
      job: { $in: ids },
      stage: { $in: ["plan", "write", "image", "brand", "draft"] },
    })
      .select("-data.embedding -data.recentScenes")
      .lean();
    const byJob = new Map();
    for (const row of rows) {
      const id = String(row.job);
      if (!byJob.has(id)) byJob.set(id, {});
      byJob.get(id)[row.stage] = row.data;
    }
    return byJob;
  },
});

// One queue row for the CRM.
export const studioView = (job, outputs = {}) => {
  const base = jobView(job, outputs, {});
  const { write, image, brand, draft } = outputs;
  const request = job.studio || {};
  return {
    ...base,
    topic: request.topic || outputs.plan?.topic || null,
    blogId: request.blogId || null,
    blogTitle: outputs.plan?.blog?.title || null,
    note: request.note || null,
    requestedBy: request.requestedBy || null,
    fromJob: request.fromJob || null,
    sameConcept: Boolean(request.concept?.scene),
    concept: write
      ? {
          eyebrow: write.banner?.eyebrow || null,
          headline: write.banner?.headline || null,
          subline: write.banner?.subline || null,
          scene: write.scene || null,
          subjects: Array.isArray(write.subjects) ? write.subjects : [],
          people: write.people || null,
          caption: write.caption || null,
          altText: write.altText || null,
          model: write.model || null,
          // Creative system v2 (null on older concepts).
          creativeVersion: Number(write.creative?.version) || null,
          direction: write.direction
            ? {
                message: write.direction.message || null,
                composition: write.direction.composition || null,
                compositionReason: write.direction.compositionReason || null,
                humanPresence: write.direction.humanPresence || null,
                detail: write.direction.detail || null,
                motion: write.direction.motion || null,
                lighting: write.direction.lighting || null,
                background: write.direction.background || null,
                subjects: Array.isArray(write.direction.subjects)
                  ? write.direction.subjects.map((s) => ({
                      name: s.name,
                      look: s.look,
                      role: s.role,
                      catalogueId: s.catalogueId || null,
                    }))
                  : [],
              }
            : null,
        }
      : null,
    visualCheck: image?.check
      ? {
          passed: image.check.passed ?? null,
          skipped: Boolean(image.check.skipped),
          score:
            typeof image.check.score === "number" ? image.check.score : null,
          summary: image.check.summary || null,
          warnings: image.check.warnings || [],
          rejected: (image.rejected || []).map((r) => ({
            url: r.url || null,
            score: r.score ?? null,
            failures: r.failures || [],
          })),
        }
      : null,
    catalogueReferences: image?.catalogueReferences || [],
    photoUrl: image?.url || null,
    imageModel: image?.model || null,
    costUsd: typeof image?.costUsd === "number" ? image.costUsd : null,
    finalUrl: brand?.url || null,
    socialPostId: draft?.postId || null,
    createdAt: iso(job.createdAt),
    actions: {
      retry: canRetry(job),
      cancel: canSkip(job),
      runNow: canRunNow(job),
      requeue: !RUNNABLE.includes(job.status),
      sameConcept: !RUNNABLE.includes(job.status) && Boolean(write?.scene),
    },
  };
};

export const createImageStudio = ({
  jobs = mongoJobs(),
  store,
  settingsService,
  imageService,
  runScheduledJob,
  clock = Date.now,
}) => {
  // Refused before anything is queued: automation off, OpenAI not ready,
  // budget or daily limit used up, too many studio jobs waiting.
  const checkReady = async (settings) => {
    if (!settings.enabled)
      throw new BoardError(
        "AUTOMATION_OFF",
        "Automation is off. Turn it on in Blog Automation → Settings first.",
        409,
      );
    const status = await imageService.validateConfig();
    if (!status.ready) {
      const error = new BoardError(
        "PENDING_CONFIGURATION",
        `GPT Image isn't ready: ${status.problems.join("; ")}`,
        409,
      );
      error.details = { problems: status.problems };
      throw error;
    }
    const estimate = await imageService.estimate({ size: STUDIO_SIZE });
    if (estimate.usd > status.budget.remainingUsd)
      throw new BoardError(
        "BUDGET_EXCEEDED",
        `Not enough image budget left ($${status.budget.remainingUsd.toFixed(2)} left, about $${estimate.usd.toFixed(2)} needed)`,
        409,
      );
    if (status.budget.usedToday >= status.budget.dailyLimit)
      throw new BoardError(
        "DAILY_LIMIT",
        `Today's limit of ${status.budget.dailyLimit} pictures is used up`,
        409,
      );
    if ((await jobs.countQueued()) >= MAX_STUDIO_QUEUED)
      throw new BoardError(
        "QUEUE_FULL",
        `${MAX_STUDIO_QUEUED} studio posts are already waiting. Wait for them to finish.`,
        409,
      );
    return estimate;
  };

  const kick = async (userId) => {
    if (!runScheduledJob) return null;
    try {
      return await runScheduledJob(CONTENT_SCHEDULER_KEY, userId);
    } catch (error) {
      return { started: false, reason: String(error?.message || error) };
    }
  };

  const viewOf = async (key) => {
    const job = await jobs.findJob(key);
    if (!job) return null;
    const outputs = await jobs.outputsFor([job._id]);
    return studioView(job, outputs.get(String(job._id)));
  };

  const queue = async (request, { userId, actor } = {}) => {
    const requestId = text(request?.requestId, 64);
    if (!REQUEST_ID.test(requestId))
      throw new BoardError(
        "INVALID_REQUEST_ID",
        "Send requestId: 8-64 letters, digits, - or _ (one per Generate press)",
      );
    const topic = text(request?.topic, MAX_TOPIC + 1);
    const blogId = text(request?.blogId, 24);
    const note = text(request?.note, MAX_NOTE + 1);
    const details = {};
    if (topic.length > MAX_TOPIC)
      details.topic = `At most ${MAX_TOPIC} characters`;
    if (note.length > MAX_NOTE) details.note = `At most ${MAX_NOTE} characters`;
    if (blogId && !BLOG_ID.test(blogId)) details.blogId = "Not a blog id";
    if (!topic && !blogId) details.topic = "Enter a topic or pick a blog";
    if (Object.keys(details).length) {
      const error = new BoardError("INVALID_REQUEST", "Check the form");
      error.details = details;
      throw error;
    }

    const settings = await settingsService.getContentSettings();
    const now = new Date(clock());
    const date = localDate(now, settings.timezone);
    const slot = `studio-${requestId}`;
    const key = jobKey(date, slot);
    // The same press sent twice: the job already queued, nothing new.
    const existing = await jobs.findJob(key);
    if (existing) return { created: false, job: await viewOf(key) };

    const estimate = await checkReady(settings);
    const { created } = await store.ensureSlotJob(
      {
        key,
        channel: "instagram_studio",
        kind: "studio",
        date,
        slot,
        timezone: settings.timezone,
        prepareAt: now,
        draftBy: new Date(now.getTime() + STUDIO_WINDOW_MS),
        studio: {
          topic: topic || null,
          blogId: blogId || null,
          note: note || null,
          requestedBy: actor ? String(actor).slice(0, 120) : null,
          fromJob: request.fromJob || null,
          ...(request.concept ? { concept: request.concept } : {}),
        },
      },
      now,
    );
    const run = created ? await kick(userId) : null;
    return {
      created,
      job: await viewOf(key),
      estimateUsd: estimate.usd,
      run,
    };
  };

  return {
    // Newest first.
    async list({ limit = 30 } = {}) {
      const size = Math.min(Math.max(Number(limit) || 30, 1), 100);
      const rows = await jobs.listJobs(size);
      const outputs = await jobs.outputsFor(rows.map((row) => row._id));
      return {
        jobs: rows.map((row) => studioView(row, outputs.get(String(row._id)))),
        maxQueued: MAX_STUDIO_QUEUED,
        size: STUDIO_SIZE,
      };
    },

    request: queue,

    // A NEW job from a finished one. same_concept: Claude's headline, scene
    // and caption are kept, only the picture is made again. new_concept:
    // Claude and the picture again, same topic/blog/note.
    async requeue(key, { mode, requestId } = {}, context = {}) {
      if (!REQUEUE_MODES.includes(mode))
        throw new BoardError(
          "INVALID_MODE",
          `mode must be one of ${REQUEUE_MODES.join(", ")}`,
        );
      const source = await jobs.findJob(key);
      if (!source || source.kind !== "studio")
        throw new BoardError("JOB_NOT_FOUND", "No such studio job", 404);
      if (RUNNABLE.includes(source.status))
        throw new BoardError(
          "STILL_QUEUED",
          "This job is still in the queue. Wait for it to finish or cancel it.",
          409,
        );
      let concept = null;
      if (mode === "same_concept") {
        const outputs = (await jobs.outputsFor([source._id])).get(
          String(source._id),
        );
        const write = outputs?.write;
        if (!write?.scene)
          throw new BoardError(
            "NO_CONCEPT",
            "This job has no concept yet. Requeue it with a new concept.",
            409,
          );
        concept = {
          eyebrow: write.banner?.eyebrow || "",
          headline: write.banner?.headline || "",
          subline: write.banner?.subline || "",
          scene: write.scene,
          ...(Array.isArray(write.subjects) && write.subjects.length
            ? { subjects: write.subjects }
            : {}),
          ...(write.people ? { people: write.people } : {}),
          ...(write.direction ? { direction: write.direction } : {}),
          caption: write.caption || "",
          altText: write.altText || "",
        };
      }
      const request = source.studio || {};
      return queue(
        {
          requestId,
          topic: request.topic || "",
          blogId: request.blogId || "",
          note: request.note || "",
          fromJob: source.key,
          ...(concept ? { concept } : {}),
        },
        context,
      );
    },
  };
};
