import ContentJob from "../../models/content/contentJob.js";
import ContentOutput from "../../models/content/contentOutput.js";
import ImageBudget from "../../models/content/imageBudget.js";
import ImageGeneration from "../../models/content/imageGeneration.js";
import SocialPost from "../../models/socialPost.js";
import AquaBlog from "../../models/blog.js";

// Mongo reads (and the few job writes) behind the Content Calendar. Every
// query is bounded by a date range or a limit and uses existing indexes
// (content_jobs date/status; social posts status/publishSchedule/
// publishedAt; the image ledger day/jobKey).

const OUTPUT_FIELDS = [
  "job",
  "stage",
  "data.title",
  "data.focus",
  "data.blog.title",
  "data.blogId",
  "data.postId",
  "data.provider",
  "data.model",
  "data.direction.composition",
  "data.slides",
].join(" ");

const POST_FIELDS = [
  "title",
  "status",
  "format",
  "platforms",
  "scheduledFor",
  "publishedAt",
  "createdAt",
  "updatedAt",
  "media.imageUrl",
  "origin",
  "campaign.slot",
  "campaign.topic",
  "campaign.blogTitle",
  "campaign.composition",
  "review.decision",
  "publishSchedule.state",
  "publishSchedule.at",
  "publishSchedule.attempts",
  "publishSchedule.lastError",
  "reel.render.status",
  "reel.render.queuedAt",
  "reel.config.mode",
  "reel.config.slides",
  "reel.config.audioMode",
  "story.state",
  "threads.state",
  "storyOnPublish",
  "threadsOnPublish",
  "history",
].join(" ");

const LEDGER_FIELDS =
  "key day provider model purpose status costUsd costSource estimatedUsd jobKey createdAt";

export const createMongoCalendarSources = ({
  Job = ContentJob,
  Output = ContentOutput,
  Post = SocialPost,
  Blog = AquaBlog,
  Generation = ImageGeneration,
  Budget = ImageBudget,
} = {}) => ({
  jobs: ({ fromDate, toDate }) =>
    Job.find({ date: { $gte: fromDate, $lte: toDate } })
      .select("-studio.concept")
      .sort({ prepareAt: 1 })
      .limit(3000)
      .lean(),

  jobsByStatus: (statuses, { since, startedOnly } = {}) =>
    Job.find({
      status: { $in: statuses },
      ...(since ? { updatedAt: { $gte: since } } : {}),
      ...(startedOnly ? { startedAt: { $ne: null } } : {}),
    })
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean(),

  jobOutputs: (ids) =>
    Output.find({ job: { $in: ids } })
      .select(OUTPUT_FIELDS)
      .lean(),

  posts: ({ fromAt, toAt }) =>
    Post.find({
      $or: [
        { "publishSchedule.at": { $gte: fromAt, $lt: toAt } },
        { publishedAt: { $gte: fromAt, $lt: toAt } },
        { scheduledFor: { $gte: fromAt, $lt: toAt } },
        { createdAt: { $gte: fromAt, $lt: toAt } },
      ],
    })
      .select(POST_FIELDS)
      .sort({ createdAt: 1 })
      .limit(1500)
      .lean(),

  postsWhere: (kind, { now, limit = 20 }) => {
    const filters = {
      scheduled: {
        status: "approved",
        "publishSchedule.state": "scheduled",
        "publishSchedule.at": { $gte: now },
      },
      awaiting: { status: "draft" },
      failed: {
        $or: [
          { "publishSchedule.state": "failed" },
          { "story.state": "failed" },
          { "threads.state": "failed" },
        ],
        updatedAt: { $gte: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) },
      },
    };
    const sort =
      kind === "scheduled" ? { "publishSchedule.at": 1 } : { createdAt: -1 };
    return Post.find(filters[kind])
      .select(POST_FIELDS)
      .sort(sort)
      .limit(limit)
      .lean();
  },

  blogs: ({ fromAt, toAt }) =>
    Blog.find({
      $or: [
        { publishedAt: { $gte: fromAt, $lt: toAt } },
        { createdAt: { $gte: fromAt, $lt: toAt } },
      ],
    })
      .select("title status generatedBy createdAt publishedAt slug")
      .sort({ createdAt: 1 })
      .limit(500)
      .lean(),

  ledger: ({ fromDay, toDay }) =>
    Generation.find({ day: { $gte: fromDay, $lte: toDay } })
      .select(LEDGER_FIELDS)
      .limit(5000)
      .lean(),

  ledgerByJobs: (keys) =>
    Generation.find({ jobKey: { $in: keys } })
      .select(LEDGER_FIELDS)
      .limit(5000)
      .lean(),

  imageBudget: async () => {
    const doc = await Budget.findById("openai").lean();
    return {
      spentUsd: doc?.spentUsd || 0,
      reservedUsd: Math.max(0, doc?.reservedUsd || 0),
      day: doc?.day || "",
      dayCount: doc?.dayCount || 0,
    };
  },

  counts: async () => {
    const [blogDrafts, postDrafts] = await Promise.all([
      Blog.countDocuments({ status: "draft" }),
      Post.countDocuments({ status: "draft" }),
    ]);
    return { blogDrafts, postDrafts };
  },

  history: async ({ limit }) => {
    const [jobs, posts] = await Promise.all([
      Job.find({
        status: {
          $in: [
            "drafted",
            "missed",
            "skipped",
            "failed:plan",
            "failed:write",
            "failed:image",
            "failed:brand",
            "failed:validate",
            "failed:draft",
          ],
        },
      })
        .select("-studio.concept")
        .sort({ finishedAt: -1, updatedAt: -1 })
        .limit(limit)
        .lean(),
      Post.find({
        $or: [
          { status: { $in: ["published", "rejected"] } },
          { "publishSchedule.state": { $in: ["failed", "cancelled"] } },
        ],
      })
        .select(POST_FIELDS)
        .sort({ updatedAt: -1 })
        .limit(limit)
        .lean(),
    ]);
    const outputs = jobs.length
      ? await Output.find({ job: { $in: jobs.map((job) => job._id) } })
          .select(OUTPUT_FIELDS)
          .lean()
      : [];
    return { jobs, posts, outputs };
  },

  findJob: (key) => Job.findOne({ key }).lean(),
  insertJob: async (doc) => {
    try {
      await Job.create(doc);
    } catch (error) {
      if (error?.code === 11000) {
        const conflict = new Error(
          "The scheduler made this job meanwhile. Refresh and try again.",
        );
        conflict.code = "JOB_CHANGED";
        conflict.status = 409;
        throw conflict;
      }
      throw error;
    }
  },
  updateJob: (filter, update) => Job.updateOne(filter, update),
  deleteJob: (filter) => Job.deleteOne(filter),
});
