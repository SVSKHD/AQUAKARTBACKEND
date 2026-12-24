import { createHash, randomUUID } from "node:crypto";
import { BlogToolError } from "./errors.js";
import { hashArgs } from "./operations.js";
import { createDriveImporter, versionOf } from "./driveImport.js";
import { downloadTrustedFile } from "./imageInput.js";
import { startHeartbeat, validateCaption } from "./instagramTools.js";
import { errorRecord, errorView, publishOutcomeOf } from "./metaErrors.js";
import { MCP_SCOPES } from "./config.js";
import {
  campaignView,
  cleanupView,
  publishBlockers,
  publishStateOf,
  reelVideoReady,
  reelView,
  scheduleView,
  seoView,
  storyView,
  threadsView,
  youtubeView,
} from "../../social/views.js";
import {
  parseYoutubeMeta,
  youtubeMetaOf,
} from "../../social/youtube/metadata.js";

// Social media drafts (AquaSocialPost) for the daily content automation:
// Claude creates drafts over MCP (from a poster it uploaded, or straight
// from the Aquakart Google Drive folder), staff approve or reject them in
// the CRM, and publishing is a separate explicit action on an approved
// post. Nothing here ever approves a post on behalf of an MCP client.
//
// Reuses: blogTools.storeImage (Cloudinary + SHA-256 de-duplication, the
// poster stays in Aquakart's Cloudinary permanently), driveImport.js (Drive
// folder/type/size checks), instagramTools (temporary Instagram copy,
// container, safe publish, verification and cleanup) and operations.js
// (idempotency). Dependencies are injected for tests.

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const iso = (value) => (value ? new Date(value).toISOString() : null);
const idOf = (value) => (value ? String(value._id || value) : null);
const PLATFORMS = ["instagram", "facebook", "threads", "youtube"];

// Threads / YouTube in a platforms list are the post's "also post there"
// ticks: youtube on or off; threads only switched on (leaving it out keeps
// the CRM setting, as before).
const destinationsOf = (platforms) => ({
  youtubeOnPublish: platforms.includes("youtube"),
  ...(platforms.includes("threads") ? { threadsOnPublish: true } : {}),
});
const MIN_RATIO = 4 / 5;
const MAX_RATIO = 1.91;
// Reel artwork (1080x1920) made by Blog Automation / Image Studio. Allowed
// only when the automation says so (ctx.reelArtwork) or the post is a Reel.
const REEL_RATIO = 9 / 16;
export const isReelArtwork = (media) =>
  Boolean(media?.width && media?.height) &&
  Math.abs(media.width / media.height - REEL_RATIO) <= 0.01 &&
  media.width >= 540;
const MAX_HISTORY = 40;
const CREATE_TOOL = "aquakart_create_social_draft";
const UPDATE_TOOL = "aquakart_update_social_draft";
const REEL_DRAFT_TOOL = "aquakart_create_reel_draft";

export const revisionOf = (post) => {
  const stamp = post?.updatedAt || post?.createdAt;
  return stamp ? new Date(stamp).toISOString() : "0";
};

// Instagram rules when Instagram is a target; otherwise plain text, max
// 5,000 characters.
export const checkCaption = (caption, platforms) => {
  if (platforms.includes("instagram")) return validateCaption(caption);
  const clean = String(caption || "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n/g, "\n")
    .trim();
  const problems = [];
  if (!clean) problems.push("Caption is empty");
  if ([...clean].length > 5000)
    problems.push("Caption exceeds 5,000 characters");
  if (/<\s*\/?\s*[a-z][^>]*>/i.test(clean))
    problems.push("Caption must be plain text (no HTML)");
  if (problems.length)
    throw new BlogToolError(
      "INVALID_CAPTION",
      "Caption is not valid",
      problems,
    );
  return clean;
};

// isReel: the post publishes a rendered video, whose still frame fits the
// whole picture into 9:16, so the feed's 4:5-1.91:1 rule doesn't apply;
// the picture only has to be big enough to render from.
const posterProblems = (
  media,
  platforms,
  { allowReelArtwork = false, isReel = false } = {},
) => {
  const problems = [];
  if (!media?.publicId) {
    problems.push({ check: "image", message: "No poster attached" });
    return problems;
  }
  if (isReel) {
    if (media.width && media.width < 320)
      problems.push({
        check: "imageSize",
        message: "The Reel's picture must be at least 320px wide",
      });
    return problems;
  }
  if (
    platforms.includes("instagram") &&
    !(allowReelArtwork && isReelArtwork(media))
  ) {
    const ratio =
      media.width && media.height ? media.width / media.height : null;
    if (
      !ratio ||
      ratio < MIN_RATIO - 0.005 ||
      ratio > MAX_RATIO + 0.005 ||
      media.width < 320
    )
      problems.push({
        check: "aspectRatio",
        message:
          "Instagram posters must be at least 320px wide with an aspect ratio between 4:5 and 1.91:1",
      });
  }
  return problems;
};

// Blog Automation's MCP client id (src/content/channels/blog/repo.js).
export const AUTOMATION_CLIENT_ID = "content-automation";
const ORIGIN_KEYS = [
  "imageProvider",
  "imageModel",
  "captionModel",
  "contentJob",
  "blogId",
  "festival",
];
const originFields = (origin) =>
  Object.fromEntries(
    ORIGIN_KEYS.filter(
      (key) => typeof origin?.[key] === "string" && origin[key],
    ).map((key) => [key, origin[key].slice(0, 120)]),
  );

// Where a post came from, for the CRM review screen:
//   automation   - Blog Automation's Instagram square (image/caption models)
//   google_drive - poster read from the Aquakart Google Drive folder
//   connector    - poster uploaded through the Aquakart connector (client
//                  named, e.g. ChatGPT or Claude)
//   crm          - made in the CRM
export const originView = (post) => {
  const integration = post.integration || {};
  let kind = "connector";
  if (integration.clientId === AUTOMATION_CLIENT_ID) kind = "automation";
  else if (integration.source === "crm") kind = "crm";
  else if (post.source?.type === "google_drive") kind = "google_drive";
  const stored = post.origin || {};
  return {
    kind,
    client: integration.clientName || null,
    imageProvider: stored.imageProvider || null,
    imageModel: stored.imageModel || null,
    captionModel: stored.captionModel || null,
    contentJob: stored.contentJob || null,
    blogId: stored.blogId || null,
    festival: stored.festival || null,
  };
};

export const contentKeyOf = (mediaSha, caption, platforms) =>
  sha256(`${mediaSha}\n${caption}\n${[...platforms].sort().join(",")}`);

// Fields from tool arguments or a Drive metadata file, normalized.
const normalizeFields = (input, { partial }) => {
  const out = {};
  if (input.platforms !== undefined) {
    const list = Array.isArray(input.platforms)
      ? input.platforms
      : [input.platforms];
    const platforms = [
      ...new Set(list.map((p) => String(p).trim().toLowerCase())),
    ];
    if (!platforms.length || platforms.some((p) => !PLATFORMS.includes(p)))
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "platforms must list instagram, facebook, threads and/or youtube",
      );
    out.platforms = platforms;
    Object.assign(out, destinationsOf(platforms));
  } else if (!partial) {
    out.platforms = ["instagram"];
  }
  if (input.youtube !== undefined)
    out.youtubeMeta = parseYoutubeMeta(input.youtube);
  if (input.title !== undefined) {
    const title = String(input.title || "").trim();
    if (title.length < 3 || title.length > 150)
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "title must be 3-150 characters",
      );
    out.title = title;
  } else if (!partial) {
    throw new BlogToolError(
      "VALIDATION_FAILED",
      "A title is required (argument or metadata file)",
    );
  }
  if (input.caption !== undefined) out.caption = String(input.caption ?? "");
  else if (!partial)
    throw new BlogToolError(
      "VALIDATION_FAILED",
      "A caption is required (argument, caption file or metadata file)",
    );
  for (const [key, max] of [
    ["altText", 1000],
    ["notes", 1000],
  ]) {
    if (input[key] !== undefined && input[key] !== null) {
      const value = String(input[key]).trim();
      if (value.length > max)
        throw new BlogToolError(
          "VALIDATION_FAILED",
          `${key} must be at most ${max} characters`,
        );
      out[key] = value;
    } else if (input[key] === null) out[key] = "";
  }
  if (input.scheduledFor !== undefined) {
    if (input.scheduledFor === null || input.scheduledFor === "") {
      out.scheduledFor = null;
    } else {
      const date = new Date(input.scheduledFor);
      if (Number.isNaN(date.getTime()))
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "scheduledFor must be an ISO date-time",
        );
      out.scheduledFor = date;
    }
  }
  return out;
};

export const createSocialTools = ({
  store,
  blogTools,
  instagramTools,
  drive = null,
  runOperation,
  config,
  // Imported Reel videos (reelUploadTools.js); null without them.
  reelUploads = null,
  // Blog Automation settings: social.autoPublish.enabled (the master switch
  // for automatic publishing) and social.reels.allowSilentPublish.
  getSettings = async () => ({}),
  now = () => new Date(),
  audit = async () => {},
  log = console,
  fetchMediaBytes = (media) =>
    downloadTrustedFile(media.imageUrl, {
      trustedHosts: ["res.cloudinary.com"],
      maxBytes: config.imageMaxBytes,
    }),
}) => {
  const importer = createDriveImporter({ drive, config });
  const event = (status, by, note) => ({
    status,
    at: now(),
    by: by ? String(by) : undefined,
    ...(note ? { note: String(note).slice(0, 300) } : {}),
  });
  const pushHistory = (...events) => ({
    history: { $each: events, $slice: -MAX_HISTORY },
  });
  const logEvent = (fields) => log.log(JSON.stringify(fields));
  // Editing or rejecting a post drops its publish instruction.
  // Cancels a planned publish. An automatic one also returns the post to
  // manual approval (a person decides from then on).
  const cancelScheduleFields = (post, note) =>
    post.publishSchedule?.state === "scheduled"
      ? {
          "publishSchedule.state": "cancelled",
          "publishSchedule.note": note,
          "publishSchedule.finishedAt": now(),
          ...(post.publishSchedule.auto
            ? { "publishMode.mode": "manual", "publishMode.note": note }
            : {}),
        }
      : {};

  const publishView = (entry) =>
    entry?.status
      ? {
          status: entry.status,
          assetId: entry.assetId || null,
          externalId: entry.externalId || null,
          permalink: entry.permalink || null,
          publishedAt: iso(entry.publishedAt),
          step: entry.status === "pending" ? entry.step || null : null,
          stepAt: entry.status === "pending" ? iso(entry.stepAt) : null,
          outcome: entry.status === "failed" ? entry.outcome || null : null,
          attempt: entry.attempt || 0,
          lastError: errorView(entry.lastError),
        }
      : null;

  const checksOf = (post) => {
    // A Reel publishes its video, so 9:16 artwork is fine there; a picture
    // post with Reel artwork still can't be published as a picture.
    const problems = posterProblems(post.media, post.platforms || [], {
      allowReelArtwork: post.format === "reel",
      isReel: post.format === "reel",
    }).map((problem) =>
      problem.check === "aspectRatio" && isReelArtwork(post.media)
        ? {
            ...problem,
            message:
              'This picture is 9:16 Reel artwork: make a Reel, or use "Post as a picture" (4:5 version, no video)',
          }
        : problem,
    );
    try {
      checkCaption(post.caption, post.platforms || []);
    } catch (error) {
      problems.push({
        check: "caption",
        message: [error.message, ...(error.details || [])].join(": "),
      });
    }
    if (post.format === "reel" && !reelVideoReady(post)) {
      const render = post.reel?.render;
      problems.push({
        check: "video",
        message:
          render?.status === "failed" &&
          render.configHash === post.reel?.configHash
            ? `The video failed to render: ${render.error?.message || "unknown error"}`
            : "The video isn't rendered and checked yet",
      });
    }
    const warnings = [];
    if (!post.altText && post.format !== "reel")
      warnings.push({
        check: "altText",
        message: "No alt text; add an accessible image description",
      });
    if (post.platforms?.includes("facebook"))
      warnings.push({
        check: "facebook",
        message:
          "Facebook publishing is not available yet; only Instagram will be posted",
      });
    return { readyForReview: problems.length === 0, problems, warnings };
  };

  const view = (post) => {
    const built = baseView(post);
    built.publishState = publishStateOf(built);
    return built;
  };

  const baseView = (post) => ({
    postId: String(post._id),
    title: post.title,
    platforms: post.platforms || [],
    status: post.status,
    caption: post.caption,
    altText: post.altText || "",
    notes: post.notes || "",
    scheduledFor: iso(post.scheduledFor),
    revision: revisionOf(post),
    image: post.media?.publicId
      ? {
          mediaId: idOf(post.media.mediaId),
          imageUrl: post.media.imageUrl,
          width: post.media.width ?? null,
          height: post.media.height ?? null,
          format: post.media.format || null,
          bytes: post.media.bytes ?? null,
        }
      : null,
    source: {
      type: post.source?.type || "media",
      folderId: post.source?.folderId || null,
      imageFileId: post.source?.imageFileId || null,
      captionFileId: post.source?.captionFileId || null,
      metadataFileId: post.source?.metadataFileId || null,
    },
    origin: originView(post),
    review: post.review?.decision
      ? {
          decision: post.review.decision,
          by: idOf(post.review.by),
          at: iso(post.review.at),
          note: post.review.note || "",
          auto: post.review.auto === true,
        }
      : null,
    publishing: {
      instagram: publishView(post.publishing?.instagram),
      facebook: publishView(post.publishing?.facebook),
    },
    publishedAt: iso(post.publishedAt),
    format: post.format || "image",
    reel: reelView(post),
    publishSchedule: scheduleView(post),
    // manual | auto_now | auto_scheduled (docs/SOCIAL_AUTOPUBLISH.md).
    publishMode: {
      mode: post.publishMode?.mode || "manual",
      at: iso(post.publishMode?.at),
      client: post.publishMode?.client || null,
      setAt: iso(post.publishMode?.setAt),
      note: post.publishMode?.note || null,
    },
    // The post's history (newest last, at most 40): drafts, approvals,
    // automatic publishing, publish attempts and cancellations.
    log: (post.history || []).map((entry) => ({
      status: entry.status,
      at: iso(entry.at),
      by: entry.by ? String(entry.by) : null,
      note: entry.note || null,
    })),
    story: storyView(post),
    storyOnPublish:
      typeof post.storyOnPublish === "boolean" ? post.storyOnPublish : null,
    threads: threadsView(post),
    threadsOnPublish:
      typeof post.threadsOnPublish === "boolean" ? post.threadsOnPublish : null,
    // YouTube Shorts (docs/SOCIAL_YOUTUBE.md): its own status and link, the
    // "also upload to YouTube" tick and the metadata it is uploaded with.
    youtube: youtubeView(post),
    youtubeOnPublish:
      typeof post.youtubeOnPublish === "boolean" ? post.youtubeOnPublish : null,
    youtubeMeta: post.format === "reel" ? youtubeMetaOf(post) : null,
    // Set while a picture post uses the 4:5 version of 9:16 Reel artwork.
    reelArtwork: post.reelArtwork?.imageUrl
      ? {
          imageUrl: post.reelArtwork.imageUrl,
          width: post.reelArtwork.width ?? null,
          height: post.reelArtwork.height ?? null,
        }
      : null,
    // A picture post whose poster is 9:16 Reel artwork: it needs a Reel or
    // "Post as a picture" (4:5 version) before it can be approved.
    needsFeedPicture: post.format !== "reel" && isReelArtwork(post.media),
    seo: seoView(post),
    cleanup: cleanupView(post),
    campaign: campaignView(post),
    createdAt: iso(post.createdAt),
    updatedAt: iso(post.updatedAt),
    checks: checksOf(post),
  });

  const loadPost = async (postId) => {
    const post = await store.findSocialPost(postId);
    if (!post)
      throw new BlogToolError(
        "SOCIAL_POST_NOT_FOUND",
        "No social post with that id",
      );
    return post;
  };

  const checkRevision = (post, expectedRevision) => {
    if (expectedRevision && expectedRevision !== revisionOf(post))
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed since you read it; get it again and retry",
        { currentRevision: revisionOf(post) },
      );
  };

  const mediaSnapshot = (media) => ({
    mediaId: media._id,
    publicId: media.publicId,
    imageUrl: media.secureUrl,
    width: media.width,
    height: media.height,
    format: media.format,
    bytes: media.bytes,
    sha256: media.sha256,
  });

  const activeMedia = async (mediaId) => {
    const media = await store.findMediaById(mediaId);
    if (!media || media.status !== "active")
      throw new BlogToolError(
        "MEDIA_NOT_FOUND",
        "Upload the poster first (aquakart_create_image_upload or aquakart_upload_image) and pass its mediaId",
      );
    return media;
  };

  const assertPoster = (media, platforms, options) => {
    const problems = posterProblems(media, platforms, options);
    if (problems.length)
      throw new BlogToolError("INVALID_ASPECT_RATIO", problems[0].message, {
        width: media.width ?? null,
        height: media.height ?? null,
      });
  };

  const audited = (action, ctx, postId, metadata = {}) =>
    audit({
      action,
      adminUserId: ctx.auth.adminUserId,
      resourceType: "social_post",
      resourceId: postId,
      metadata: {
        clientId: ctx.auth.clientId,
        correlationId: ctx.correlationId,
        ...metadata,
      },
    });

  // Edits shared by the MCP update tool and the CRM. MCP may edit drafts
  // and rejected posts; CRM reviewers may also edit approved posts. Any
  // edit puts the post back to draft, so it needs (re-)approval.
  const applyEdit = async (
    post,
    fields,
    ctx,
    { allowApproved, operationId },
  ) => {
    const allowed = [
      "draft",
      "rejected",
      ...(allowApproved ? ["approved"] : []),
    ];
    if (!allowed.includes(post.status))
      throw new BlogToolError(
        "SOCIAL_POST_NOT_EDITABLE",
        `A ${post.status} post cannot be edited${allowApproved ? "" : " through MCP; approved posts are edited in the CRM"}`,
        { status: post.status },
      );
    if (post.publishSchedule?.state === "publishing")
      throw Object.assign(
        new BlogToolError(
          "PUBLISH_IN_PROGRESS",
          "This post is being published right now",
        ),
        { retryable: true },
      );
    const { mediaId, ...rest } = fields;
    if (mediaId && post.format === "reel")
      throw new BlogToolError(
        "SOCIAL_POST_NOT_EDITABLE",
        "This post is a Reel; change it back to a picture post before replacing the picture",
      );
    const changes = normalizeFields(rest, { partial: true });
    const platforms = changes.platforms || post.platforms;
    if (
      (changes.youtubeOnPublish || changes.youtubeMeta) &&
      post.format !== "reel"
    )
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "Only a Reel (video) can go to YouTube",
        { field: "platforms" },
      );
    if (changes.youtubeMeta)
      changes.youtubeMeta = {
        ...(post.youtubeMeta || {}),
        ...changes.youtubeMeta,
      };
    const caption = checkCaption(
      changes.caption !== undefined ? changes.caption : post.caption,
      platforms,
    );
    let media = null;
    if (mediaId) media = mediaSnapshot(await activeMedia(mediaId));
    const poster = media || post.media;
    // The current poster was accepted when the post was made (Reel artwork
    // included); a replacement picture must be a feed shape.
    assertPoster(poster, platforms, {
      allowReelArtwork: post.format === "reel" || !media,
    });
    const contentKey = contentKeyOf(poster.sha256, caption, platforms);
    if (contentKey !== post.contentKey) {
      const other = await store.findSocialPostByContentKey(contentKey);
      if (other && String(other._id) !== String(post._id))
        throw new BlogToolError(
          "DUPLICATE_SOCIAL_POST",
          "Another post already has this poster, caption and platforms",
          { postId: String(other._id), status: other.status },
        );
    }
    const set = {
      ...changes,
      caption,
      contentKey,
      status: "draft",
      ...cancelScheduleFields(post, "Cancelled because the post was edited"),
      ...(media ? { media } : {}),
      ...(operationId
        ? { "integration.lastUpdatedByOperation": operationId }
        : {}),
    };
    const updated = await store.updateSocialPost(
      String(post._id),
      { status: post.status, updatedAt: post.updatedAt ?? null },
      {
        $set: set,
        $push: pushHistory(
          event(
            "draft",
            ctx.auth.adminUserId,
            `edited (${Object.keys(fields).join(", ")})`,
          ),
        ),
      },
    );
    if (!updated)
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed while updating; get it again and retry",
      );
    return updated;
  };

  // ---- Imported Reel videos (aquakart_create_reel_draft) ----------------
  const assertUploadReady = (upload) => {
    if (upload.status === "failed")
      throw new BlogToolError(
        "REEL_UPLOAD_FAILED",
        upload.error?.message || "The video was refused",
        { problems: upload.error?.problems || [] },
      );
    if (upload.status !== "ready" || !upload.video?.url || !upload.poster)
      throw Object.assign(
        new BlogToolError(
          "REEL_UPLOAD_NOT_READY",
          `The video isn't ready yet (status ${upload.status}); poll aquakart_get_reel_upload`,
          { status: upload.status },
        ),
        { retryable: true },
      );
  };
  const externalOf = (upload, args, ctx) => ({
    hash: `external:${upload.video.sha256.slice(0, 40)}`,
    record: {
      uploadId: upload._id,
      sourceSha256: upload.sourceSha256,
      ...(args.category
        ? { category: String(args.category).slice(0, 60) }
        : {}),
      ...(args.language
        ? { language: String(args.language).slice(0, 20) }
        : {}),
      client: ctx.auth.clientName || ctx.auth.clientId,
      importedAt: now(),
      audio: upload.validation?.audio || null,
      branding: upload.branding || null,
      source: upload.validation?.source || null,
      preBranded: Boolean(upload.preBranded),
      variants: upload.variants || null,
      overlay: {
        enabled: !upload.preBranded,
        error: upload.overlayError || null,
      },
    },
  });
  const readyRender = (upload, hash) => ({
    status: "ready",
    configHash: hash,
    attempts: 0,
    profile: upload.video.profile || "standard",
    finishedAt: upload.readyAt || now(),
    validation: {
      profile: upload.video.profile || "standard",
      ok: true,
      problems: [],
      checkedAt: upload.validation?.checkedAt || now(),
      summary: upload.validation?.summary || null,
    },
    video: upload.video,
  });

  // A new imported video for an existing imported Reel (MCP update with
  // reelUploadId). The upload must have been made for this post. The post
  // goes back to draft (approval dropped) and a planned publish is
  // cancelled; the caption and the rest stay.
  const replaceReelVideo = async (post, uploadId, ctx, operationId) => {
    if (post.format !== "reel" || !post.reel?.external?.sourceSha256)
      throw new BlogToolError(
        "SOCIAL_POST_NOT_EDITABLE",
        "Only a Reel imported through aquakart_create_reel_draft can get a new video file",
      );
    if (!["draft", "rejected", "approved"].includes(post.status))
      throw new BlogToolError(
        "SOCIAL_POST_NOT_EDITABLE",
        `A ${post.status} post's video can't be replaced`,
        { status: post.status },
      );
    if (post.publishSchedule?.state === "publishing")
      throw Object.assign(
        new BlogToolError(
          "PUBLISH_IN_PROGRESS",
          "This post is being published right now",
        ),
        { retryable: true },
      );
    const upload = await reelUploads.loadOwnedUpload(uploadId, ctx);
    if (
      String(upload.reservedPostId) !== String(post._id) ||
      !upload.replacesPost
    )
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "This upload wasn't made for this post; create it with aquakart_create_reel_upload { replacesPostId }",
      );
    if (upload.postId && String(upload.postId) === String(post._id))
      return post;
    assertUploadReady(upload);
    if (upload.sourceSha256 === post.reel.external.sourceSha256) {
      await reelUploads.markUsed(upload, post._id).catch(() => {});
      return post;
    }
    const external = externalOf(
      upload,
      {
        category: post.reel.external.category,
        language: post.reel.external.language,
      },
      ctx,
    );
    external.record.importedAt = post.reel.external.importedAt || now();
    external.record.replacedAt = now();
    const updated = await store.updateSocialPost(
      String(post._id),
      { status: post.status, updatedAt: post.updatedAt ?? null },
      {
        $set: {
          status: "draft",
          media: upload.poster,
          contentKey: contentKeyOf(
            upload.poster.sha256,
            post.caption,
            post.platforms,
          ),
          "reel.configHash": external.hash,
          "reel.configuredAt": now(),
          "reel.updatedBy": ctx.auth.adminUserId,
          "reel.external": external.record,
          "reel.render": readyRender(upload, external.hash),
          ...cancelScheduleFields(
            post,
            "Cancelled because the video was replaced",
          ),
          ...(operationId
            ? { "integration.lastUpdatedByOperation": operationId }
            : {}),
        },
        $push: pushHistory(
          event(
            "draft",
            ctx.auth.adminUserId,
            post.status === "approved"
              ? "video replaced; approval removed"
              : "video replaced",
          ),
        ),
      },
    );
    if (!updated)
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed while updating; get it again and retry",
      );
    await reelUploads.markUsed(upload, post._id);
    return updated;
  };

  // ---- Automatic publishing (docs/SOCIAL_AUTOPUBLISH.md) -----------------
  // publishMode manual (default) keeps the CRM approval. auto_now and
  // auto_scheduled approve the post on behalf of the signed-in staff member
  // and plan the publish through the same publishSchedule the CRM's Publish
  // now / Schedule uses, so the scheduled job, its retries, the never-twice
  // Instagram flow and the separate Threads cross-post all apply unchanged.
  // Needs the social:autopublish scope (CRM permission social.autopublish)
  // and the master switch Settings → social.autoPublish.enabled.
  const PUBLISH_MODES = ["manual", "auto_now", "auto_scheduled"];
  const AUTO_MIN_LEAD_MS = 60 * 1000;
  const AUTO_MAX_AHEAD_MS = 60 * 24 * 60 * 60 * 1000;
  let kickPublish = async () => {};
  // { auth, publisher } from social/index.js (YouTube Shorts), or null.
  let youtube = null;
  // Threads connection status for aquakart_get_social_connections.
  let threadsStatus = null;
  const destinationList = (post) => [
    ...new Set([
      ...(post.platforms || ["instagram"]),
      ...(post.youtubeOnPublish === true ? ["youtube"] : []),
    ]),
  ];
  const settingsOf = () => getSettings().catch(() => ({}));
  const clientOf = (ctx) =>
    String(ctx.auth.clientName || ctx.auth.clientId || "MCP client").slice(
      0,
      80,
    );

  // A pending automatic publish goes back to manual approval (draft).
  const backToManual = async (post, ctx, note, operationId) => {
    if (
      post.status === "publishing" ||
      post.publishSchedule?.state === "publishing"
    )
      throw Object.assign(
        new BlogToolError(
          "PUBLISH_IN_PROGRESS",
          "This post is being published right now",
        ),
        { retryable: true },
      );
    const pendingAuto =
      post.publishSchedule?.auto && post.publishSchedule.state === "scheduled";
    if (!pendingAuto && (post.publishMode?.mode || "manual") === "manual")
      return post;
    const updated = await store.updateSocialPost(
      String(post._id),
      { status: post.status, updatedAt: post.updatedAt ?? null },
      {
        $set: {
          ...(pendingAuto && post.status === "approved"
            ? { status: "draft", review: null }
            : {}),
          ...cancelScheduleFields(post, note),
          publishMode: {
            mode: "manual",
            by: ctx.auth.adminUserId,
            client: ctx.auth.clientId === "crm" ? null : clientOf(ctx),
            setAt: now(),
            note,
          },
          ...(operationId
            ? { "integration.lastUpdatedByOperation": operationId }
            : {}),
        },
        $push: pushHistory(
          event(
            pendingAuto && post.status === "approved" ? "draft" : post.status,
            ctx.auth.adminUserId,
            note,
          ),
        ),
      },
    );
    if (!updated)
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed; get it again and retry",
      );
    return updated;
  };

  // What automatic publishing needs before any post is touched: the scope,
  // the master switch, Instagram, a valid time. Returns null for manual.
  const preflightPublishMode = async (
    { publishMode, publishAt, platforms = ["instagram"] },
    ctx,
  ) => {
    if (!publishMode) return null;
    if (!PUBLISH_MODES.includes(publishMode))
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "publishMode must be manual, auto_now or auto_scheduled",
        { field: "publishMode" },
      );
    if (publishMode === "manual") return null;
    if (!ctx.auth.scopes?.includes(MCP_SCOPES.socialAutopublish))
      throw new BlogToolError(
        "INSUFFICIENT_SCOPE",
        "Automatic publishing needs the social:autopublish scope (CRM permission social.autopublish); reconnect and grant it, or use publishMode manual",
        { required: [MCP_SCOPES.socialAutopublish] },
      );
    const settings = await settingsOf();
    if (settings?.social?.autoPublish?.enabled !== true)
      throw new BlogToolError(
        "AUTO_PUBLISH_DISABLED",
        "Automatic publishing is switched off in the CRM (Social → Settings → Automatic publishing); the post stays a draft for review. Use publishMode manual, or ask an administrator to switch it on",
      );
    if (platforms.includes("instagram") && !config.instagram?.configured)
      throw new BlogToolError(
        "INSTAGRAM_NOT_CONFIGURED",
        "Instagram publishing is not configured on this server",
      );
    if (platforms.includes("youtube")) {
      const ready = youtube
        ? await youtube.auth.publishReadiness().catch(() => null)
        : null;
      if (!ready?.ok)
        throw new BlogToolError(
          ready?.code || "YOUTUBE_NOT_CONNECTED",
          `${ready?.message || "YouTube isn't connected"}. Connect it in the CRM, or leave youtube out of platforms`,
        );
    }
    const at = now();
    let when = at;
    if (publishMode === "auto_scheduled") {
      when = publishAt ? new Date(publishAt) : null;
      if (!when || Number.isNaN(when.getTime()))
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "auto_scheduled needs publishAt (ISO date-time)",
          { field: "publishAt" },
        );
      if (when.getTime() < at.getTime() + AUTO_MIN_LEAD_MS)
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "publishAt must be at least a minute from now; use auto_now to publish now",
          { field: "publishAt" },
        );
      if (when.getTime() > at.getTime() + AUTO_MAX_AHEAD_MS)
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "Posts can be scheduled up to 60 days ahead",
          { field: "publishAt" },
        );
    }
    return { settings, at, when };
  };

  const applyPublishMode = async (
    post,
    { publishMode, publishAt },
    ctx,
    operationId,
  ) => {
    if (!publishMode) return post;
    if (publishMode === "manual")
      return backToManual(
        post,
        ctx,
        "switched to manual approval",
        operationId,
      );
    const { settings, at, when } = await preflightPublishMode(
      { publishMode, publishAt, platforms: destinationList(post) },
      ctx,
    );
    if (post.status === "published")
      throw new BlogToolError(
        "ALREADY_PUBLISHED",
        "This post is already published",
      );
    if (
      post.status === "publishing" ||
      post.publishSchedule?.state === "publishing"
    )
      throw Object.assign(
        new BlogToolError(
          "PUBLISH_IN_PROGRESS",
          "This post is being published right now",
        ),
        { retryable: true },
      );
    const reschedule =
      post.status === "approved" &&
      post.publishSchedule?.auto &&
      post.publishSchedule.state === "scheduled";
    if (post.status !== "draft" && !reschedule)
      throw new BlogToolError(
        "INVALID_STATUS",
        `Only a draft can be published automatically (this one is ${post.status})`,
        { status: post.status },
      );
    // The same checks as approving and publishing in the CRM: poster,
    // caption, a ready and checked video, audio rules, Instagram set up.
    const { problems } = checksOf(post);
    if (problems.length)
      throw new BlogToolError(
        "SOCIAL_POST_NOT_READY",
        "Fix the listed problems before it can be published",
        problems,
      );
    const blockers = publishBlockers(view(post), {
      instagramConfigured: true,
      allowSilentPublish: settings?.social?.reels?.allowSilentPublish !== false,
    }).filter((blocker) => blocker.code !== "SOCIAL_POST_NOT_APPROVED");
    if (blockers.length)
      throw new BlogToolError(blockers[0].code, blockers[0].message, {
        blockers,
      });
    const client = clientOf(ctx);
    const note =
      publishMode === "auto_now"
        ? `automatic publishing: publish now (${client})`
        : `automatic publishing: ${reschedule ? "rescheduled" : "scheduled"} for ${when.toISOString()} (${client})`;
    const updated = await store.updateSocialPost(
      String(post._id),
      { status: post.status, updatedAt: post.updatedAt ?? null },
      {
        $set: {
          status: "approved",
          review: {
            decision: "approved",
            by: ctx.auth.adminUserId,
            at,
            note: `Approved automatically (${client})`,
            auto: true,
          },
          publishSchedule: {
            state: "scheduled",
            mode: publishMode === "auto_now" ? "now" : "later",
            at: when,
            by: ctx.auth.adminUserId,
            setAt: at,
            attempts: 0,
            nextAttemptAt: when,
            lockedUntil: null,
            finishedAt: null,
            lastError: null,
            note: null,
            auto: true,
            client,
          },
          publishMode: {
            mode: publishMode,
            at: when,
            by: ctx.auth.adminUserId,
            client,
            setAt: at,
            note: null,
          },
          ...(operationId
            ? { "integration.lastUpdatedByOperation": operationId }
            : {}),
        },
        $push: pushHistory(event("approved", ctx.auth.adminUserId, note)),
      },
    );
    if (!updated)
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed; get it again and retry",
      );
    await audited("mcp.social.autopublish", ctx, String(post._id), {
      mode: publishMode,
      at: when.toISOString(),
      rescheduled: Boolean(reschedule),
      ...(operationId ? { operationId } : {}),
    });
    logEvent({
      event: "mcp.social.autopublish",
      correlationId: ctx.correlationId,
      clientId: ctx.auth.clientId,
      postId: String(post._id),
      mode: publishMode,
      at: when.toISOString(),
    });
    if (publishMode === "auto_now")
      await kickPublish(ctx.auth.adminUserId).catch(() => {});
    return updated;
  };

  // After a draft is created: applies the requested mode. A refusal at this
  // point (the post isn't publishable) leaves the draft for manual review
  // and is reported in the result instead of failing the call, so the
  // draft is never lost and a retry doesn't make a second one.
  const applyModeAfterCreate = async (post, args, ctx, operationId) => {
    if (!args.publishMode || args.publishMode === "manual")
      return { post, publishMode: null };
    if (post.status !== "draft")
      return {
        post,
        publishMode: {
          applied: false,
          code: "INVALID_STATUS",
          message: `The post is ${post.status}`,
        },
      };
    try {
      const updated = await applyPublishMode(post, args, ctx, operationId);
      return { post: updated, publishMode: { applied: true } };
    } catch (error) {
      return {
        post,
        publishMode: {
          applied: false,
          code: error?.code || "INTERNAL_ERROR",
          message: String(error?.message || error).slice(0, 300),
          details: error?.details ?? null,
        },
      };
    }
  };

  // Drive inputs for a draft: poster metadata (no download yet), caption
  // text and the metadata JSON. Explicit arguments win over file values.
  const readDriveSource = async (source) => {
    const imageFile = await importer.inspectImage(source.imageFileId);
    if (source.folderId && !(imageFile.parents || []).includes(source.folderId))
      throw new BlogToolError(
        "DRIVE_FOLDER_MISMATCH",
        "The poster is not directly inside the given folderId",
      );
    const caption = source.captionFileId
      ? await importer.readText(source.captionFileId)
      : null;
    const metadata = source.metadataFileId
      ? await importer.readJson(source.metadataFileId)
      : null;
    return { imageFile, caption, metadata };
  };

  return {
    view,

    async createSocialDraft(args, ctx) {
      const started = Date.now();
      const usesDrive = Boolean(args.source);
      try {
        if (Boolean(args.mediaId) === usesDrive)
          throw new BlogToolError(
            "VALIDATION_FAILED",
            "Provide exactly one of mediaId or source",
          );
        let drivePart = null;
        if (usesDrive) {
          if (args.source.type !== "google_drive")
            throw new BlogToolError(
              "VALIDATION_FAILED",
              "source.type must be google_drive",
            );
          drivePart = await readDriveSource(args.source);
        }
        const meta = drivePart?.metadata?.data || {};
        const pick = (key) => (args[key] !== undefined ? args[key] : meta[key]);
        const fields = normalizeFields(
          {
            title: pick("title"),
            platforms: pick("platforms"),
            caption:
              args.caption !== undefined
                ? args.caption
                : (drivePart?.caption?.text ?? meta.caption),
            altText: pick("altText"),
            notes: pick("notes"),
            scheduledFor: pick("scheduledFor"),
          },
          { partial: false },
        );
        if (fields.platforms.includes("youtube"))
          throw new BlogToolError(
            "VALIDATION_FAILED",
            "YouTube takes videos only; make the post a Reel (aquakart_create_reel_draft) to upload it there",
            { field: "platforms" },
          );
        const caption = checkCaption(fields.caption, fields.platforms);

        const identity = {
          mediaId: args.mediaId,
          imageFileId: drivePart?.imageFile.id,
          imageVersion: drivePart ? versionOf(drivePart.imageFile) : undefined,
          captionHash: sha256(caption),
          title: fields.title,
          platforms: fields.platforms,
          altText: fields.altText,
          notes: fields.notes,
          scheduledFor: fields.scheduledFor
            ? fields.scheduledFor.toISOString()
            : undefined,
        };
        const idempotencyKey =
          args.idempotencyKey ||
          `social-draft:${hashArgs(CREATE_TOOL, identity).slice(0, 48)}`;

        const outcome = await runOperation(
          {
            clientId: ctx.auth.clientId,
            adminUserId: ctx.auth.adminUserId,
            tool: CREATE_TOOL,
            idempotencyKey,
            args: identity,
            correlationId: ctx.correlationId,
          },
          async (operation) => {
            let media;
            let deduplicatedImage = true;
            if (drivePart) {
              const input = await importer.downloadImage(drivePart.imageFile, {
                minWidth: 320,
                minHeight: 320,
                maxDimension: config.bannerMaxDimension,
                label: "Poster",
              });
              const saved = await blogTools.storeImage(input, ctx.auth, {
                operationId: operation.operationId,
                correlationId: ctx.correlationId,
              });
              deduplicatedImage = saved.deduplicated;
              media = await activeMedia(saved.media.mediaId);
            } else {
              media = await activeMedia(args.mediaId);
            }
            // ctx.reelArtwork comes only from the in-process automation
            // facade; MCP clients can't set it.
            assertPoster(media, fields.platforms, {
              allowReelArtwork: ctx.reelArtwork === true,
            });
            // The automation's 9:16 artwork kept with a 4:5 feed poster
            // (context only; MCP clients can't set it).
            let reelArtwork = null;
            if (ctx.reelArtworkMediaId) {
              const art = await activeMedia(ctx.reelArtworkMediaId);
              if (isReelArtwork(art)) reelArtwork = mediaSnapshot(art);
            }

            const contentKey = contentKeyOf(
              media.sha256,
              caption,
              fields.platforms,
            );
            const existing = await store.findSocialPostByContentKey(contentKey);
            if (existing)
              return {
                result: {
                  post: view(existing),
                  alreadyExists: true,
                  deduplicatedImage,
                },
              };
            let created;
            try {
              created = await store.createSocialPost({
                ...fields,
                caption,
                status: "draft",
                media: mediaSnapshot(media),
                ...(reelArtwork ? { reelArtwork } : {}),
                source: drivePart
                  ? {
                      type: "google_drive",
                      folderId: args.source.folderId,
                      imageFileId: drivePart.imageFile.id,
                      imageVersion: identity.imageVersion,
                      captionFileId: drivePart.caption?.file.id,
                      captionVersion: drivePart.caption?.version,
                      metadataFileId: drivePart.metadata?.file.id,
                      metadataVersion: drivePart.metadata?.version,
                    }
                  : { type: "media" },
                // ctx.origin comes only from the in-process automation
                // facade; MCP clients can't set it.
                ...(ctx.origin ? { origin: originFields(ctx.origin) } : {}),
                contentKey,
                integration: {
                  source: "mcp",
                  clientId: ctx.auth.clientId,
                  clientName: ctx.auth.clientName,
                  createdBy: ctx.auth.adminUserId,
                  createdByOperation: operation.operationId,
                },
                history: [event("draft", ctx.auth.adminUserId, "created")],
              });
            } catch (error) {
              if (error?.code !== 11000) throw error;
              const raced = await store.findSocialPostByContentKey(contentKey);
              return {
                result: {
                  post: view(raced),
                  alreadyExists: true,
                  deduplicatedImage,
                },
              };
            }
            await audited("mcp.social.create", ctx, created._id, {
              operationId: operation.operationId,
              mediaId: String(media._id),
              driveImageFileId: drivePart?.imageFile.id,
            });
            return {
              result: {
                post: view(created),
                alreadyExists: false,
                deduplicatedImage,
              },
            };
          },
        );
        logEvent({
          event: "mcp.social.create",
          correlationId: ctx.correlationId,
          clientId: ctx.auth.clientId,
          ok: true,
          postId: outcome.result.post.postId,
          alreadyExists: outcome.result.alreadyExists,
          replayed: outcome.replayed,
          durationMs: Date.now() - started,
        });
        return {
          ...outcome.result,
          operationId: outcome.operationId,
          replayed: outcome.replayed,
        };
      } catch (error) {
        logEvent({
          event: "mcp.social.create",
          correlationId: ctx.correlationId,
          clientId: ctx.auth.clientId,
          ok: false,
          code: error?.code || "INTERNAL_ERROR",
          durationMs: Date.now() - started,
        });
        throw error;
      }
    },

    async updateSocialDraft(args, ctx) {
      const { postId, expectedRevision, idempotencyKey, ...fields } = args;
      if (!Object.values(fields).some((value) => value !== undefined))
        throw new BlogToolError("VALIDATION_FAILED", "No fields to update");
      const outcome = await runOperation(
        {
          clientId: ctx.auth.clientId,
          adminUserId: ctx.auth.adminUserId,
          tool: UPDATE_TOOL,
          idempotencyKey,
          args,
          correlationId: ctx.correlationId,
        },
        async (operation) => {
          let post = await loadPost(postId);
          checkRevision(post, expectedRevision);
          const { reelUploadId, publishMode, publishAt, ...edits } = fields;
          await preflightPublishMode(
            {
              publishMode,
              publishAt,
              platforms: edits.platforms || destinationList(post),
            },
            ctx,
          );
          // A new video file first (it may drop the approval), then any
          // other edits on the result.
          if (reelUploadId)
            post = await replaceReelVideo(
              post,
              reelUploadId,
              ctx,
              operation.operationId,
            );
          let updated = Object.values(edits).some((v) => v !== undefined)
            ? await applyEdit(post, edits, ctx, {
                allowApproved: false,
                operationId: operation.operationId,
              })
            : post;
          // The publish mode last, on the edited post (an automatic mode
          // checks the post as it now is).
          if (publishMode)
            updated = await applyPublishMode(
              updated,
              { publishMode, publishAt },
              ctx,
              operation.operationId,
            );
          await audited("mcp.social.update", ctx, postId, {
            operationId: operation.operationId,
            fields: Object.keys(fields),
          });
          return { result: { post: view(updated) } };
        },
      );
      return {
        ...outcome.result,
        operationId: outcome.operationId,
        replayed: outcome.replayed,
      };
    },

    // aquakart_create_reel_draft: the CRM draft for a finished video that
    // aquakart_create_reel_upload received and the server checked and
    // branded (status "ready"). The video is used as it is: it is never
    // rendered again, and the Reel settings don't apply. One draft per video
    // file (reel.external.sourceSha256) and per upload; a retry (same key,
    // or the same upload) returns the same post. Never approves or publishes.
    async createReelDraft(args, ctx) {
      if (!reelUploads)
        throw new BlogToolError(
          "NOT_CONFIGURED",
          "Reel uploads are not available on this server",
        );
      const started = Date.now();
      // youtube metadata without a platforms list: Instagram + YouTube.
      const platformsArg =
        args.platforms ??
        (args.youtube !== undefined ? ["instagram", "youtube"] : undefined);
      const fields = normalizeFields(
        {
          title: args.title,
          platforms: platformsArg,
          caption: args.caption,
          notes: args.notes,
          scheduledFor: args.scheduledFor,
          youtube: args.youtube,
        },
        { partial: false },
      );
      const caption = checkCaption(fields.caption, fields.platforms);
      if (
        !["instagram", "threads", "youtube"].some((p) =>
          fields.platforms.includes(p),
        )
      )
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "A Reel needs instagram, threads or youtube among the platforms",
        );
      // Automatic publishing is checked before anything is created.
      await preflightPublishMode({ ...args, platforms: fields.platforms }, ctx);
      const outcome = await runOperation(
        {
          clientId: ctx.auth.clientId,
          adminUserId: ctx.auth.adminUserId,
          tool: REEL_DRAFT_TOOL,
          idempotencyKey: args.idempotencyKey,
          args,
          correlationId: ctx.correlationId,
        },
        async (operation) => {
          const upload = await reelUploads.loadOwnedUpload(args.uploadId, ctx);
          // An existing draft (a retry, or the same video again) still gets
          // the requested publish mode while it is a draft.
          const existingResult = async (existing) => {
            const moded = await applyModeAfterCreate(
              existing,
              args,
              ctx,
              operation.operationId,
            );
            return {
              result: {
                post: view(moded.post),
                alreadyExists: true,
                publishMode: moded.publishMode,
              },
            };
          };
          if (upload.postId) {
            const existing = await store.findSocialPost(String(upload.postId));
            if (existing) return existingResult(existing);
          }
          if (upload.replacesPost)
            throw new BlogToolError(
              "VALIDATION_FAILED",
              "This upload replaces the video of an existing post; pass it as reelUploadId to aquakart_update_social_draft",
              { postId: String(upload.reservedPostId) },
            );
          assertUploadReady(upload);
          const same = await store.findSocialPostByExternalSha?.(
            upload.sourceSha256,
          );
          if (same) {
            await reelUploads.markUsed(upload, same._id).catch(() => {});
            return existingResult(same);
          }
          const external = externalOf(upload, args, ctx);
          let created;
          try {
            created = await store.createSocialPost({
              _id: upload.reservedPostId,
              ...fields,
              caption,
              format: "reel",
              status: "draft",
              media: upload.poster,
              source: { type: "media" },
              contentKey: contentKeyOf(
                upload.poster.sha256,
                caption,
                fields.platforms,
              ),
              reel: {
                configHash: external.hash,
                shareToFeed: args.shareToFeed !== false,
                configuredAt: now(),
                updatedBy: ctx.auth.adminUserId,
                external: external.record,
                render: readyRender(upload, external.hash),
              },
              ...(typeof args.threads === "boolean"
                ? { threadsOnPublish: args.threads }
                : {}),
              integration: {
                source: "mcp",
                clientId: ctx.auth.clientId,
                clientName: ctx.auth.clientName,
                createdBy: ctx.auth.adminUserId,
                createdByOperation: operation.operationId,
              },
              history: [
                event("draft", ctx.auth.adminUserId, "imported Reel video"),
              ],
            });
          } catch (error) {
            if (error?.code !== 11000) throw error;
            const raced =
              (await store.findSocialPost(String(upload.reservedPostId))) ||
              (await store.findSocialPostByExternalSha?.(upload.sourceSha256));
            if (!raced)
              throw new BlogToolError(
                "DUPLICATE_SOCIAL_POST",
                "Another post already has this poster, caption and platforms",
              );
            return existingResult(raced);
          }
          await reelUploads.markUsed(upload, created._id);
          await audited("mcp.social.reel_import", ctx, created._id, {
            operationId: operation.operationId,
            uploadId: String(upload._id),
            sourceSha256: upload.sourceSha256,
            preBranded: Boolean(upload.preBranded),
          });
          const moded = await applyModeAfterCreate(
            created,
            args,
            ctx,
            operation.operationId,
          );
          return {
            result: {
              post: view(moded.post),
              alreadyExists: false,
              publishMode: moded.publishMode,
            },
          };
        },
      );
      logEvent({
        event: "mcp.social.reel_draft",
        correlationId: ctx.correlationId,
        clientId: ctx.auth.clientId,
        postId: outcome.result.post.postId,
        alreadyExists: outcome.result.alreadyExists,
        replayed: outcome.replayed,
        durationMs: Date.now() - started,
      });
      return {
        ...outcome.result,
        operationId: outcome.operationId,
        replayed: outcome.replayed,
      };
    },

    async getSocialDraft({ postId }) {
      return { post: view(await loadPost(postId)) };
    },

    // social/index.js hands in the scheduled-publish job's kick, so an
    // automatic "publish now" starts within seconds, not at the next minute.
    setPublishKick(fn) {
      kickPublish = typeof fn === "function" ? fn : async () => {};
    },

    // social/index.js hands in YouTube ({ auth, publisher }).
    setYoutube(value) {
      youtube = value?.auth
        ? { auth: value.auth, publisher: value.publisher }
        : null;
      threadsStatus = value?.threadsStatus || null;
    },

    // aquakart_get_social_connections: which destinations can publish now
    // (no tokens, ids of the accounts only).
    async getSocialConnections() {
      const yt = youtube ? await youtube.auth.status().catch(() => null) : null;
      const threads = threadsStatus
        ? await threadsStatus().catch(() => null)
        : null;
      return {
        instagram: {
          configured: Boolean(config.instagram?.configured),
          connected: Boolean(config.instagram?.configured),
        },
        threads: threads || { connected: null },
        youtube: yt
          ? {
              configured: yt.ready,
              connected: yt.health === "connected" || yt.health === "unchecked",
              health: yt.health,
              channelId: yt.connection?.channelId || null,
              channelTitle: yt.connection?.title || null,
              lastCheckedAt: yt.connection?.lastCheckedAt
                ? new Date(yt.connection.lastCheckedAt).toISOString()
                : null,
            }
          : { configured: false, connected: false, health: "not_configured" },
      };
    },

    // aquakart_retry_youtube / CRM: send a failed YouTube upload again
    // (Instagram and Threads are never touched).
    async retryYoutube({ postId }) {
      if (!youtube)
        throw new BlogToolError("NOT_CONFIGURED", "YouTube isn't available");
      const updated = await youtube.publisher.retry(postId);
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; get it again",
        );
      await kickPublish().catch(() => {});
      return { post: view(updated) };
    },

    // CRM: the branding overlay (official logo + aquakart.co.in added by the
    // server) on or off for an imported Reel. Switches the video in use
    // between the stored versions; nothing is rendered again, the caption,
    // audio and the client's own branding stay as they are. The preview is
    // the video in use, which is the one published. A changed video needs
    // approval again (an approved or scheduled post goes back to draft).
    async setReelOverlay({ postId, enabled, expectedRevision }, ctx) {
      if (typeof enabled !== "boolean")
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "enabled must be true or false",
          {
            field: "enabled",
          },
        );
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      const external = post.reel?.external;
      if (post.format !== "reel" || !external?.sourceSha256)
        throw new BlogToolError(
          "SOCIAL_POST_NOT_EDITABLE",
          "Only a Reel imported through MCP has a branding overlay switch",
        );
      if (!["draft", "rejected", "approved"].includes(post.status))
        throw new BlogToolError(
          "SOCIAL_POST_NOT_EDITABLE",
          `A ${post.status} post's video can't be changed`,
          { status: post.status },
        );
      if (post.publishSchedule?.state === "publishing")
        throw Object.assign(
          new BlogToolError(
            "PUBLISH_IN_PROGRESS",
            "This post is being published right now",
          ),
          { retryable: true },
        );
      const variant = external.variants?.[enabled ? "branded" : "plain"];
      if (!variant?.url || !variant.sha256)
        throw new BlogToolError(
          "OVERLAY_UNAVAILABLE",
          enabled
            ? `The branded version couldn't be made${external.overlay?.error?.message ? `: ${external.overlay.error.message}` : ""}; send the video in again to retry`
            : "This Reel has no version without the overlay (it was imported before the switch existed); send the video in again",
          { variant: enabled ? "branded" : "plain" },
        );
      // CRM-only: returns the stored post (the controller builds the view).
      if (post.reel?.render?.video?.publicId === variant.publicId)
        return { post, changed: false };
      const { asUploaded, publishable, ...video } = variant;
      const hash = `external:${variant.sha256.slice(0, 40)}`;
      const wasApproved = post.status === "approved";
      const note = `branding overlay ${enabled ? "on" : "off"}${wasApproved ? "; approval removed" : ""}`;
      const updated = await store.updateSocialPost(
        postId,
        { status: post.status, updatedAt: post.updatedAt ?? null },
        {
          $set: {
            ...(wasApproved ? { status: "draft" } : {}),
            "reel.configHash": hash,
            "reel.render.configHash": hash,
            "reel.render.video": { ...video, renderedAt: now() },
            "reel.external.overlay": {
              ...(external.overlay || {}),
              enabled,
              changedAt: now(),
              changedBy: ctx.auth.adminUserId
                ? String(ctx.auth.adminUserId)
                : null,
            },
            ...cancelScheduleFields(
              post,
              "Cancelled because the branding overlay changed",
            ),
          },
          $push: pushHistory(
            event(
              wasApproved ? "draft" : post.status,
              ctx.auth.adminUserId,
              note,
            ),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await audited("crm.social.reel_overlay", ctx, postId, {
        enabled,
        reapprove: wasApproved,
      });
      return { post: updated, changed: true };
    },

    // CRM: an automatic post back to manual approval (cancels its planned
    // automatic publish; the post returns to draft for review).
    async setManualPublishing({ postId, expectedRevision }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      const updated = await backToManual(
        post,
        ctx,
        "switched to manual approval in the CRM",
      );
      if (updated !== post)
        await audited("crm.social.publish_mode_manual", ctx, postId);
      return { post: updated };
    },

    async listSocialDrafts({ status, platform, query, page = 1, limit = 20 }) {
      const { items, total } = await store.listSocialPosts({
        status,
        platform,
        query,
        skip: (page - 1) * limit,
        limit,
      });
      return { posts: items.map(view), page, limit, total };
    },

    // CRM edit (reviewers): same rules as the MCP update, plus approved
    // posts, which go back to draft.
    async editSocialPost({ postId, expectedRevision, ...fields }, ctx) {
      if (!Object.values(fields).some((value) => value !== undefined))
        throw new BlogToolError("VALIDATION_FAILED", "No fields to update");
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      const updated = await applyEdit(post, fields, ctx, {
        allowApproved: true,
      });
      await audited("crm.social.update", ctx, postId, {
        fields: Object.keys(fields),
      });
      return { post: view(updated) };
    },

    // CRM approve/reject. Only people can approve; there is no MCP tool.
    async reviewSocialPost({ postId, decision, note, expectedRevision }, ctx) {
      if (!["approved", "rejected"].includes(decision))
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "decision must be approved or rejected",
        );
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      if (post.publishSchedule?.state === "publishing")
        throw Object.assign(
          new BlogToolError(
            "PUBLISH_IN_PROGRESS",
            "This post is being published right now",
          ),
          { retryable: true },
        );
      const from = decision === "approved" ? ["draft"] : ["draft", "approved"];
      if (!from.includes(post.status))
        throw new BlogToolError(
          "INVALID_STATUS",
          `A ${post.status} post cannot be ${decision}`,
          { status: post.status },
        );
      if (decision === "approved") {
        const { problems } = checksOf(post);
        if (problems.length)
          throw new BlogToolError(
            "SOCIAL_POST_NOT_READY",
            "Fix the listed problems before approving",
            problems,
          );
      }
      if (decision === "rejected" && !String(note || "").trim())
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "Give a reason when rejecting a post",
        );
      const updated = await store.updateSocialPost(
        postId,
        { status: post.status, updatedAt: post.updatedAt ?? null },
        {
          $set: {
            status: decision,
            ...(decision === "rejected"
              ? cancelScheduleFields(
                  post,
                  "Cancelled because the post was rejected",
                )
              : {}),
            review: {
              decision,
              by: ctx.auth.adminUserId,
              at: now(),
              note: String(note || "")
                .trim()
                .slice(0, 1000),
            },
          },
          $push: pushHistory(event(decision, ctx.auth.adminUserId, note)),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed while reviewing; reload and retry",
        );
      await audited(
        `crm.social.${decision === "approved" ? "approve" : "reject"}`,
        ctx,
        postId,
      );
      return { post: view(updated) };
    },

    // Deletes a REJECTED post (CRM only, after a reason was given). Published
    // and other posts are never deleted. Its generated files are left to the
    // weekly media cleanup, which treats files of a deleted post as orphans.
    // Deleting again is not an error.
    async deleteSocialPost({ postId, expectedRevision }, ctx) {
      const post = await store.findSocialPost(postId);
      if (!post) return { deleted: true, postId, alreadyDeleted: true };
      checkRevision(post, expectedRevision);
      if (post.status !== "rejected")
        throw new BlogToolError(
          "SOCIAL_POST_NOT_DELETABLE",
          "Only rejected posts can be deleted; reject it with a reason first",
          { status: post.status },
        );
      const removed = await store.deleteSocialPost(postId, {
        status: "rejected",
        updatedAt: post.updatedAt ?? null,
      });
      if (!removed)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await audited("crm.social.delete", ctx, postId, {
        title: String(post.title || "").slice(0, 150),
        reason: String(post.review?.note || "").slice(0, 300),
        mediaId: post.media?.mediaId ? String(post.media.mediaId) : null,
      });
      return { deleted: true, postId, alreadyDeleted: false };
    },

    // A publish left in "publishing" by a restart (lease expired; no
    // scheduled run owns it). Never publishes: it asks Meta what happened
    // through the Instagram asset and records that.
    //   published     -> the post is marked published (caller runs the
    //                    after-publish steps)
    //   not_published -> back to approved; nothing went live
    //   uncertain     -> back to approved with outcome "uncertain"; any
    //                    retry reconciles before publishing
    async recoverStalePublish(postId) {
      const post = await loadPost(postId);
      const lease = post.publishing?.lockedUntil;
      if (post.status !== "publishing" || !lease || new Date(lease) >= now())
        return { state: "skipped" };
      const stale = {
        status: "publishing",
        "publishing.lockedUntil": lease,
        "publishing.owner": post.publishing?.owner ?? null,
      };
      const ig = post.publishing?.instagram || {};
      let asset = ig.assetId ? await store.findAsset?.(ig.assetId) : null;
      if (!asset) {
        const sha =
          post.format === "reel"
            ? post.reel?.render?.video?.sha256
            : post.media?.sha256;
        asset = sha ? await store.findAssetBySha?.(sha) : null;
      }
      let outcome = "not_published";
      let view = null;
      if (asset) {
        const result = await instagramTools.reconcileAsset(asset.assetId);
        outcome = result.outcome;
        view = result.asset;
      }
      if (outcome === "in_progress") return { state: "skipped" };
      if (outcome === "published") {
        const at = view.publishedAt ? new Date(view.publishedAt) : now();
        await store.updateSocialPost(postId, stale, {
          $set: {
            status: "published",
            publishedAt: at,
            "publishing.lockedUntil": null,
            "publishing.owner": null,
            "publishing.instagram": {
              status: "published",
              assetId: view.assetId,
              externalId: view.instagramMediaId,
              permalink: view.permalink,
              publishedAt: at,
              attempt: ig.attempt || 0,
            },
          },
          $push: pushHistory(
            event(
              "published",
              null,
              "confirmed with Instagram after a restart",
            ),
          ),
        });
        return { state: "published" };
      }
      const uncertain = outcome !== "not_published";
      await store.updateSocialPost(postId, stale, {
        $set: {
          status: "approved",
          "publishing.lockedUntil": null,
          "publishing.owner": null,
          "publishing.instagram.status": "failed",
          "publishing.instagram.step": null,
          "publishing.instagram.outcome": uncertain ? "uncertain" : "not_sent",
          "publishing.instagram.lastError": {
            code: uncertain ? "PUBLISH_UNCERTAIN" : "PUBLISH_INTERRUPTED",
            message: uncertain
              ? "The server restarted while posting and Instagram hasn't confirmed what happened; it is checked again before any retry"
              : "The server restarted before this was posted; nothing went live",
            at: now(),
            retryable: true,
            step: ig.step || undefined,
          },
        },
        $push: pushHistory(
          event(
            "approved",
            null,
            uncertain
              ? "publish interrupted by a restart; outcome uncertain"
              : "publish interrupted by a restart; nothing posted",
          ),
        ),
      });
      return { state: uncertain ? "uncertain" : "not_published" };
    },

    // Publishes an APPROVED post to Instagram (CRM button or the MCP tool).
    // The permanent poster is copied to Instagram's temporary folder by
    // instagramTools, which owns container creation, the never-twice
    // publish, verification and cleanup. Facebook is recorded as
    // unsupported. A failure returns the post to approved for a retry;
    // retries reuse the same Instagram operations, so an uncertain earlier
    // attempt is reconciled with Meta instead of posting twice.
    async publishSocialPost({ postId, expectedRevision }, ctx) {
      const started = Date.now();
      let post = await loadPost(postId);
      if (post.status === "published")
        return { post: view(post), alreadyPublished: true };
      if (!post.platforms.includes("instagram"))
        throw new BlogToolError(
          "PLATFORM_NOT_SUPPORTED",
          "Only Instagram publishing is available; Facebook is not set up yet",
        );
      if (!config.instagram?.configured)
        throw new BlogToolError(
          "INSTAGRAM_NOT_CONFIGURED",
          "Instagram publishing is not configured on this server",
        );
      checkRevision(post, expectedRevision);
      const isReel = post.format === "reel";
      if (isReel && !reelVideoReady(post))
        throw new BlogToolError(
          "REEL_NOT_READY",
          "The Reel's video isn't rendered and checked yet",
        );
      const lockedUntil = new Date(now().getTime() + config.operationLockMs);
      // The lease owner: only this call renews the lease and writes the
      // outcome. A takeover after a crash gets a new owner, so a stale
      // worker's late writes are ignored.
      const owner = randomUUID();
      // Fresh attempt: after a confirmed failure whose stored error would
      // otherwise be replayed (not retryable: e.g. an expired token, since
      // fixed), the next publish uses new idempotency keys. Uncertain
      // outcomes never get one: they are reconciled with Meta first. The
      // Instagram asset (one per picture/video) still refuses to publish
      // twice and reconciles anything uncertain.
      const previous = post.publishing?.instagram;
      const attempt =
        (previous?.attempt || 0) +
        (previous?.status === "failed" &&
        ["failed", "not_sent"].includes(previous.outcome) &&
        previous.lastError?.retryable === false
          ? 1
          : 0);
      const claimed = await store.updateSocialPost(
        postId,
        {
          $or: [
            { status: "approved" },
            { status: "publishing", "publishing.lockedUntil": { $lt: now() } },
          ],
        },
        {
          $set: {
            status: "publishing",
            "publishing.lockedUntil": lockedUntil,
            "publishing.owner": owner,
            "publishing.requestedBy": ctx.auth.adminUserId,
            "publishing.instagram.status": "pending",
            "publishing.instagram.step": "preparing",
            "publishing.instagram.stepAt": now(),
            "publishing.instagram.outcome": null,
            "publishing.instagram.attempt": attempt,
          },
          $push: pushHistory(
            event(
              "publishing",
              ctx.auth.adminUserId,
              attempt > (previous?.attempt || 0)
                ? `fresh attempt ${attempt}`
                : undefined,
            ),
          ),
        },
      );
      if (!claimed) {
        post = await loadPost(postId);
        if (post.status === "published")
          return { post: view(post), alreadyPublished: true };
        if (post.status === "publishing")
          throw Object.assign(
            new BlogToolError(
              "PUBLISH_IN_PROGRESS",
              "This post is being published right now",
            ),
            { retryable: true },
          );
        throw new BlogToolError(
          "SOCIAL_POST_NOT_APPROVED",
          "Only approved posts can be published; approve it in the CRM first",
          { status: post.status },
        );
      }
      post = claimed;
      const mine = { status: "publishing", "publishing.owner": owner };
      const stopHeartbeat = startHeartbeat(
        () =>
          store.updateSocialPost(postId, mine, {
            $set: {
              "publishing.lockedUntil": new Date(
                now().getTime() + config.operationLockMs,
              ),
            },
          }),
        Math.floor(config.operationLockMs / 3),
      );
      const stepCtx = {
        ...ctx,
        onStep: (step) => {
          store
            .updateSocialPost(postId, mine, {
              $set: {
                "publishing.instagram.step": step,
                "publishing.instagram.stepAt": now(),
              },
            })
            ?.catch?.(() => {});
        },
      };
      // Reels hand Meta the rendered video (validated, stored in
      // Cloudinary) by URL; the IMAGE branch is unchanged.
      const video = isReel ? post.reel.render.video : null;
      const suffix = attempt > 0 ? `-a${attempt}` : "";
      const tag = isReel
        ? `${postId}-reel-${sha256(`${video.sha256}\n${post.caption}`).slice(0, 16)}${suffix}`
        : `${postId}-${sha256(`${post.media.sha256}\n${post.caption}\n${post.altText || ""}`).slice(0, 16)}${suffix}`;
      try {
        let assetId;
        if (isReel) {
          const prepared = await instagramTools.prepareInstagramReel(
            { idempotencyKey: `social-ig-reel-${tag}`, video },
            ctx,
          );
          assetId = prepared.asset.assetId;
        } else {
          const bytes = await fetchMediaBytes(post.media);
          const upload = await instagramTools.uploadInstagramImage(
            {
              idempotencyKey: `social-ig-upload-${tag}`,
              imageBase64: bytes.toString("base64"),
            },
            ctx,
          );
          assetId = upload.asset.assetId;
        }
        // Remember the asset while publishing: a publish interrupted by a
        // restart is reconciled through it (recoverStalePublish).
        await store
          .updateSocialPost(postId, mine, {
            $set: { "publishing.instagram.assetId": assetId },
          })
          ?.catch?.(() => {});
        const published = await instagramTools.publishInstagram(
          {
            idempotencyKey: `social-ig-publish-${tag}`,
            assetId,
            caption: post.caption,
            ...(post.altText && !isReel ? { altText: post.altText } : {}),
            // Only sent when off, so older keys/arguments stay identical.
            ...(isReel && post.reel?.shareToFeed === false
              ? { shareToFeed: false }
              : {}),
            // Slide Reels: cover from slide 1 once its text is in.
            ...(isReel && Number.isInteger(post.reel?.coverOffsetMs)
              ? { thumbOffsetMs: post.reel.coverOffsetMs }
              : {}),
          },
          stepCtx,
        );
        stopHeartbeat();
        const asset = published.asset;
        const at = asset.publishedAt ? new Date(asset.publishedAt) : now();
        // Published and verified on Instagram: recorded even if this
        // worker's lease was taken over meanwhile (the asset is the truth).
        const done = await store.updateSocialPost(
          postId,
          { status: "publishing" },
          {
            $set: {
              status: "published",
              publishedAt: at,
              "publishing.lockedUntil": null,
              "publishing.owner": null,
              "publishing.instagram": {
                status: "published",
                assetId: asset.assetId,
                externalId: asset.instagramMediaId,
                permalink: asset.permalink,
                publishedAt: at,
                attempt,
              },
              ...(post.platforms.includes("facebook")
                ? { "publishing.facebook": { status: "unsupported" } }
                : {}),
            },
            $push: pushHistory(event("published", ctx.auth.adminUserId)),
          },
        );
        await audited("social.publish", ctx, postId, {
          instagramMediaId: asset.instagramMediaId,
          assetId: asset.assetId,
        });
        logEvent({
          event: "social.publish",
          correlationId: ctx.correlationId,
          clientId: ctx.auth.clientId,
          postId,
          ok: true,
          instagramMediaId: asset.instagramMediaId,
          durationMs: Date.now() - started,
        });
        return {
          post: view(done || (await loadPost(postId))),
          alreadyPublished: Boolean(published.alreadyPublished),
        };
      } catch (caught) {
        stopHeartbeat();
        const code = caught?.code || "INTERNAL_ERROR";
        const record = errorRecord(
          caught instanceof BlogToolError
            ? caught
            : {
                code,
                message: "Publishing failed",
                retryable: caught?.retryable,
              },
          { at: now() },
        );
        // Only the lease owner writes the outcome.
        await store
          .updateSocialPost(postId, mine, {
            $set: {
              status: "approved",
              "publishing.lockedUntil": null,
              "publishing.owner": null,
              "publishing.instagram.status": "failed",
              "publishing.instagram.step": null,
              "publishing.instagram.outcome": publishOutcomeOf(code),
              "publishing.instagram.lastError": record,
            },
            $push: pushHistory(
              event(
                "approved",
                ctx.auth.adminUserId,
                `publish failed: ${code}`,
              ),
            ),
          })
          .catch(() => {});
        logEvent({
          event: "social.publish",
          correlationId: ctx.correlationId,
          clientId: ctx.auth.clientId,
          postId,
          ok: false,
          code,
          durationMs: Date.now() - started,
        });
        throw caught;
      }
    },
  };
};
