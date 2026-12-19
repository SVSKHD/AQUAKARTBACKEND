import { localDate, slotInstant } from "../lib/time.js";
import { RUNNABLE } from "../statuses.js";
import { blogStage, estimateFor, jobStage, postStage } from "./forecast.js";

// Calendar items: one shape for every kind of record the calendar shows,
// built from the existing records (content jobs, social posts, blogs) and
// from projected occurrences. Pure functions; the service loads the data.
//
// certainty
//   projected         worked out from the schedule; no record yet
//   confirmed         a planned job (or an approved post scheduled to go out)
//   queued            a job being made now
//   pending_approval  made, waiting for a person
//   unscheduled       approved (or a draft blog) with no publish time
//   done              finished, published, failed, skipped or rejected

export const ITEM_TYPES = Object.freeze([
  "blog",
  "manual_blog",
  "banner",
  "instagram_post",
  "instagram_reel",
  "festival",
  "studio",
]);
export const PLATFORMS = Object.freeze([
  "website",
  "instagram",
  "instagram_story",
  "threads",
  "facebook",
]);
export const CERTAINTIES = Object.freeze([
  "projected",
  "confirmed",
  "queued",
  "pending_approval",
  "unscheduled",
  "done",
]);

const iso = (value) => (value ? new Date(value).toISOString() : null);
const usd = (value) => Math.round((Number(value) || 0) * 1_000_000) / 1_000_000;

// Ledger rows -> what one job really cost so far.
export const ledgerCost = (rows = []) => {
  let actualUsd = 0;
  let estimatedUsd = 0;
  let reservedUsd = 0;
  let uncertain = 0;
  for (const row of rows) {
    if (row.status === "reserved") reservedUsd += row.estimatedUsd || 0;
    else if (row.costSource === "usage") actualUsd += row.costUsd || 0;
    else estimatedUsd += row.costUsd || 0;
    if (row.status === "uncertain") uncertain += 1;
  }
  return {
    actualUsd: usd(actualUsd),
    settledEstimateUsd: usd(estimatedUsd),
    reservedUsd: usd(reservedUsd),
    pictures: rows.filter((row) =>
      ["succeeded", "uncertain"].includes(row.status),
    ).length,
    uncertain,
  };
};

// Cost block of an item. Paid pictures come from the ledger; parts with no
// recorded cost (Claude, rendering, audio) are listed as unavailable.
const costBlock = ({ ledger, estimate, beforeImage }) => {
  const unavailable = estimate?.unavailable || ["anthropic"];
  if (
    ledger &&
    (ledger.actualUsd || ledger.settledEstimateUsd || ledger.reservedUsd)
  )
    return {
      currency: "USD",
      basis:
        ledger.settledEstimateUsd || ledger.reservedUsd ? "mixed" : "actual",
      actualUsd: ledger.actualUsd,
      settledEstimateUsd: ledger.settledEstimateUsd,
      reservedUsd: ledger.reservedUsd,
      estimatedUsd: null,
      maxUsd: null,
      pictures: ledger.pictures,
      uncertain: ledger.uncertain,
      unavailable,
    };
  if (beforeImage && estimate)
    return {
      currency: "USD",
      basis: "estimate",
      actualUsd: null,
      estimatedUsd: estimate.expectedUsd,
      maxUsd: estimate.maxUsd,
      unavailable,
      lines: estimate.lines,
    };
  // Past the picture step with no paid picture in the ledger: no picture was
  // paid for; other parts stay unknown.
  return {
    currency: "USD",
    basis: beforeImage ? "unavailable" : "none",
    actualUsd: beforeImage ? null : 0,
    estimatedUsd: null,
    maxUsd: null,
    unavailable,
  };
};

const CHANNEL_TYPES = {
  blog: "blog",
  blog_banner: "banner",
  instagram_festival: "festival",
  instagram_studio: "studio",
};

export const jobType = (job, settings) =>
  CHANNEL_TYPES[job.channel] ||
  (settings?.social?.reels?.automatic ? "instagram_reel" : "instagram_post");

const ESTIMATE_KIND = {
  blog: "blog",
  banner: "blog",
  festival: "festival",
  studio: "social",
  instagram_post: "social",
  instagram_reel: "social",
};

const BEFORE_IMAGE = new Set(["planned", "text_ready"]);

const socialPlatforms = (settings) => {
  const reel = settings?.social?.reels?.automatic === true;
  return [
    "instagram",
    ...(reel && settings?.social?.reels?.publishStory !== false
      ? ["instagram_story"]
      : []),
    ...(settings?.social?.threads?.crossPost ? ["threads"] : []),
  ];
};

export const jobItem = (job, { outputs = {}, ledger, settings, now }) => {
  const type = jobType(job, settings);
  const stage = jobStage(job, now);
  const plan = outputs.plan || {};
  const write = outputs.write || {};
  const draft = outputs.draft || {};
  const status = job.status;
  const certainty = RUNNABLE.includes(status)
    ? status === "planned" && !job.startedAt
      ? "confirmed"
      : "queued"
    : status === "drafted"
      ? "pending_approval"
      : status === "buffer"
        ? "unscheduled"
        : "done";
  const slotName = String(job.slot || "").replace(/^ig-/, "");
  const suggested =
    job.kind === "social" && job.channel === "instagram_square"
      ? settings?.social?.publishTimes?.[slotName]
      : null;
  const title =
    write.blog?.title ||
    plan.title ||
    (job.festival?.name ? `${job.festival.name} greeting` : null) ||
    job.studio?.topic ||
    `${type === "blog" ? "Blog" : "Post"} · ${job.slot}`;
  const generateAt = iso(job.prepareAt);
  const publishAt =
    job.channel === "instagram_festival"
      ? iso(job.draftBy)
      : suggested
        ? slotInstant(
            job.date,
            suggested,
            job.timezone || settings?.timezone || "Asia/Kolkata",
          ).toISOString()
        : null;
  return {
    id: `job:${job.key}`,
    source: "job",
    type,
    certainty,
    stage,
    rawStatus: status,
    title,
    date: job.date,
    at: publishAt || generateAt,
    generateAt,
    deadlineAt: iso(job.draftBy),
    publishAt,
    publishBasis: publishAt ? "suggested" : null,
    platforms:
      type === "blog" || type === "banner"
        ? ["website"]
        : socialPlatforms(settings),
    festival: job.festival?.name || null,
    campaign: job.studio?.topic || plan.focus || null,
    provider: outputs.image?.provider || null,
    model: outputs.image?.model || null,
    composition: outputs.image?.direction?.composition || null,
    slides: Array.isArray(outputs.image?.slides)
      ? outputs.image.slides.length
      : null,
    approval:
      status === "drafted"
        ? "pending"
        : certainty === "done"
          ? null
          : "not_yet",
    attempts: job.attempts || 0,
    retries: Math.max(
      0,
      (job.history || []).filter((h) => /retried|resumed/.test(h.note || ""))
        .length,
    ),
    failure: job.lastError
      ? {
          stage: job.lastError.stage || null,
          code: job.lastError.code || null,
          message: job.lastError.message || "",
          at: iso(job.lastError.at),
        }
      : null,
    cost: costBlock({
      ledger,
      estimate: estimateFor(settings, ESTIMATE_KIND[type] || "social"),
      beforeImage: BEFORE_IMAGE.has(status),
    }),
    refs: {
      jobKey: job.key,
      postId: draft.postId || null,
      blogId: draft.blogId || (job.blog ? String(job.blog) : null),
      slot: job.slot,
      timesPinned: Boolean(job.timesPinned),
    },
    running: Boolean(job.lockUntil && new Date(job.lockUntil) > new Date(now)),
    events: [
      { kind: "generate", at: generateAt, label: "Generation starts" },
      { kind: "deadline", at: iso(job.draftBy), label: "Draft due" },
      ...(publishAt
        ? [{ kind: "publish", at: publishAt, label: "Suggested publish" }]
        : []),
    ].filter((event) => event.at),
  };
};

export const projectedItem = (occurrence) => ({
  id: `projected:${occurrence.key}`,
  source: "projected",
  type: occurrence.type,
  certainty: "projected",
  stage: "planned",
  rawStatus: null,
  title: occurrence.title,
  date: occurrence.date,
  at: occurrence.publishAt || occurrence.generateAt,
  generateAt: occurrence.generateAt,
  deadlineAt: occurrence.deadlineAt,
  publishAt: occurrence.publishAt,
  publishBasis: occurrence.publishAt
    ? occurrence.publishBasis || "suggested"
    : null,
  platforms: occurrence.platforms,
  festival: occurrence.festival || null,
  festivalCategory: occurrence.category || null,
  campaign: null,
  provider: occurrence.provider,
  model: null,
  composition: null,
  slides: occurrence.slides || null,
  approval: "not_yet",
  attempts: 0,
  retries: 0,
  failure: null,
  cost: {
    currency: "USD",
    basis: "estimate",
    actualUsd: null,
    estimatedUsd: occurrence.cost.expectedUsd,
    maxUsd: occurrence.cost.maxUsd,
    unavailable: occurrence.cost.unavailable,
    lines: occurrence.cost.lines,
  },
  refs: {
    jobKey: occurrence.key,
    postId: null,
    blogId: null,
    slot: occurrence.slot,
    channel: occurrence.channel,
  },
  running: false,
  events: [
    { kind: "generate", at: occurrence.generateAt, label: "Generation starts" },
    { kind: "deadline", at: occurrence.deadlineAt, label: "Draft due" },
    ...(occurrence.publishAt
      ? [
          {
            kind: "publish",
            at: occurrence.publishAt,
            label: "Suggested publish",
          },
        ]
      : []),
  ],
});

export const postPlatforms = (post) => {
  const list = [];
  if ((post.platforms || []).includes("instagram")) list.push("instagram");
  if (post.story?.state || post.storyOnPublish === true)
    list.push("instagram_story");
  if (post.threads?.state || post.threadsOnPublish === true)
    list.push("threads");
  if ((post.platforms || []).includes("facebook")) list.push("facebook");
  return list.length ? list : ["instagram"];
};

export const postItem = (post, { jobKey = null, ledger, timezone }) => {
  const stage = postStage(post);
  const schedule = post.publishSchedule || {};
  const scheduled = schedule.state === "scheduled" && schedule.at;
  const done =
    post.status === "published" ||
    post.status === "rejected" ||
    schedule.state === "failed" ||
    schedule.state === "cancelled";
  const certainty = done
    ? "done"
    : post.status === "draft"
      ? "pending_approval"
      : scheduled
        ? "confirmed"
        : post.status === "publishing"
          ? "queued"
          : "unscheduled";
  const publishAt = iso(
    post.publishedAt || (scheduled ? schedule.at : null) || post.scheduledFor,
  );
  const at = publishAt || iso(post.createdAt);
  const type = post.origin?.festival
    ? "festival"
    : post.format === "reel"
      ? "instagram_reel"
      : "instagram_post";
  const slides =
    post.reel?.config?.mode === "slides"
      ? (post.reel?.config?.slides || []).length || null
      : null;
  return {
    id: `post:${post._id}`,
    source: "post",
    type,
    format: post.format || "image",
    certainty,
    stage,
    rawStatus: post.status,
    title: post.title,
    date: at ? localDate(at, timezone) : null,
    at,
    generateAt: iso(post.createdAt),
    deadlineAt: null,
    publishAt,
    publishBasis: post.publishedAt
      ? "published"
      : scheduled
        ? "scheduled"
        : post.scheduledFor
          ? "suggested"
          : null,
    platforms: postPlatforms(post),
    festival: post.origin?.festival || null,
    campaign: post.campaign?.topic || post.campaign?.blogTitle || null,
    provider: post.origin?.imageProvider || null,
    model: post.origin?.imageModel || null,
    composition: post.campaign?.composition || null,
    slides,
    audioMode: post.reel?.config?.audioMode || null,
    imageUrl: post.media?.imageUrl || null,
    approval:
      post.status === "draft"
        ? "pending"
        : post.status === "rejected"
          ? "rejected"
          : "approved",
    attempts: schedule.attempts || 0,
    retries: Math.max(0, (schedule.attempts || 0) - 1),
    failure: schedule.lastError
      ? {
          stage: schedule.lastError.step || "publish",
          code: schedule.lastError.code || null,
          message: schedule.lastError.message || "",
          at: iso(schedule.lastError.at),
        }
      : null,
    cost: costBlock({
      ledger,
      estimate: null,
      beforeImage: false,
    }),
    refs: {
      jobKey,
      postId: String(post._id),
      blogId: post.origin?.blogId || null,
    },
    running: stage === "publishing" || stage === "rendering",
    events: [
      { kind: "review", at: iso(post.createdAt), label: "Ready for review" },
      ...(post.reel?.render?.queuedAt
        ? [
            {
              kind: "render",
              at: iso(post.reel.render.queuedAt),
              label: "Video render",
            },
          ]
        : []),
      ...(publishAt
        ? [
            {
              kind: "publish",
              at: publishAt,
              label: post.publishedAt
                ? "Published"
                : scheduled
                  ? "Publishes"
                  : "Suggested publish",
            },
          ]
        : []),
    ].filter((event) => event.at),
  };
};

export const blogItem = (blog, { timezone }) => {
  const at = iso(blog.publishedAt || blog.createdAt);
  return {
    id: `blog:${blog._id}`,
    source: "blog",
    type: blog.generatedBy === "ai" ? "blog" : "manual_blog",
    certainty: blog.status === "published" ? "done" : "unscheduled",
    stage: blogStage(blog),
    rawStatus: blog.status,
    title: blog.title,
    date: at ? localDate(at, timezone) : null,
    at,
    generateAt: iso(blog.createdAt),
    deadlineAt: null,
    publishAt: iso(blog.publishedAt),
    publishBasis: blog.publishedAt ? "published" : null,
    platforms: ["website"],
    festival: null,
    campaign: null,
    provider: null,
    model: null,
    composition: null,
    slides: null,
    approval: blog.status === "published" ? "approved" : "pending",
    attempts: 0,
    retries: 0,
    failure: null,
    cost: {
      currency: "USD",
      basis: "unavailable",
      actualUsd: null,
      estimatedUsd: null,
      maxUsd: null,
      unavailable: ["unknown"],
    },
    refs: {
      jobKey: null,
      postId: null,
      blogId: String(blog._id),
      slug: blog.slug || null,
    },
    running: false,
    events: [
      ...(blog.publishedAt
        ? [{ kind: "publish", at: iso(blog.publishedAt), label: "Published" }]
        : [{ kind: "review", at: iso(blog.createdAt), label: "Draft saved" }]),
    ],
  };
};

// Shared filters (CRM filter bar). Every list is optional.
export const matchesFilters = (item, filters = {}) => {
  const any = (list, value) => !list?.length || list.includes(value);
  if (filters.types?.length) {
    const ok =
      filters.types.includes(item.type) ||
      item.platforms.some((p) => filters.types.includes(p)) ||
      (filters.types.includes("festival") && item.festival);
    if (!ok) return false;
  }
  if (
    filters.platforms?.length &&
    !item.platforms.some((p) => filters.platforms.includes(p))
  )
    return false;
  if (!any(filters.stages, item.stage)) return false;
  if (!any(filters.certainty, item.certainty)) return false;
  if (filters.source === "projected" && item.source !== "projected")
    return false;
  if (filters.source === "actual" && item.source === "projected") return false;
  if (filters.festival && item.festival !== filters.festival) return false;
  if (filters.provider && item.provider !== filters.provider) return false;
  if (filters.approval && item.approval !== filters.approval) return false;
  if (filters.campaign) {
    const needle = filters.campaign.toLowerCase();
    if (
      !String(item.campaign || "")
        .toLowerCase()
        .includes(needle)
    )
      return false;
  }
  if (filters.q) {
    const needle = filters.q.toLowerCase();
    const hay = [
      item.title,
      item.campaign,
      item.festival,
      item.refs?.jobKey,
      item.refs?.postId,
      item.refs?.blogId,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
};

export const byTime = (a, b) =>
  String(a.at || "").localeCompare(String(b.at || "")) ||
  a.id.localeCompare(b.id);
