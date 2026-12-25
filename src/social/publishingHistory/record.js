import { errorView } from "../../services/mcp/metaErrors.js";
import {
  instagramWanted,
  storyView,
  threadsWanted,
  youtubeWanted,
} from "../views.js";
import { threadsText } from "../threadsText.js";
import { shortsUrl, youtubeMetaOf } from "../youtube/metadata.js";

// One publishing-history record = one original piece of content (a social
// post, or an image published straight to Instagram through MCP) with the
// result on every platform it went to. Pure functions over stored records:
// nothing here writes, publishes or calls a platform.
// docs/SOCIAL_PUBLISHING_HISTORY.md

export const HISTORY_PLATFORMS = ["instagram", "threads", "youtube"];
export const HISTORY_SOURCES = [
  "claude_mcp",
  "crm_manual",
  "crm_automation",
  "other",
];
export const HISTORY_STATUSES = ["successful", "partial", "pending", "failed"];

const AUTOMATION_CLIENT_ID = "content-automation";
const CLAUDE_NAME = /\bclaude\b/i;
const CLAUDE_HOSTS = ["claude.ai", "claude.com"];

const iso = (value) => (value ? new Date(value).toISOString() : null);
const text = (value) => {
  const out = String(value ?? "").trim();
  return out || null;
};

// #tags as written. \p{M} keeps Telugu and Hindi vowel signs in the tag.
export const hashtagsIn = (value) => [
  ...new Set(
    [...String(value || "").matchAll(/#([\p{L}\p{N}\p{M}_]+)/gu)].map(
      (m) => `#${m[1]}`,
    ),
  ),
];

const hostOf = (uri) => {
  try {
    return new URL(uri).hostname;
  } catch {
    return "";
  }
};

// Who made the content.
//   claude_mcp      an MCP client the server recorded as Claude
//   crm_automation  Blog Automation (scheduled slots, festivals)
//   crm_manual      a person in the CRM (Image studio)
//   other           another MCP client (e.g. ChatGPT), or not verifiable
// evidence says what the answer rests on; nothing is guessed from captions,
// dates or the look of a post.
export const sourceOf = ({ integration = {}, manual = false }, clients) => {
  const { clientId } = integration;
  if (clientId === AUTOMATION_CLIENT_ID)
    return manual
      ? { kind: "crm_manual", client: null, evidence: "image_studio_job" }
      : { kind: "crm_automation", client: null, evidence: "automation_client" };
  if (integration.source === "crm")
    return { kind: "crm_manual", client: null, evidence: "crm_record" };
  const registered = clientId ? clients?.get(clientId) : null;
  const name = text(integration.clientName) || text(registered?.clientName);
  if (name && CLAUDE_NAME.test(name))
    return { kind: "claude_mcp", client: name, evidence: "client_name" };
  if (
    (registered?.redirectUris || []).some((uri) =>
      CLAUDE_HOSTS.includes(hostOf(uri)),
    )
  )
    return {
      kind: "claude_mcp",
      client: name,
      evidence: "client_registration",
    };
  return {
    kind: "other",
    client: name,
    evidence: name ? "client_name" : "unverified",
  };
};

// The branding of the video that was used. "preserved": the video came with
// its own Aquakart branding and no server overlay was put on top.
export const brandingOf = (post) => {
  const external = post?.reel?.external;
  if (!external?.sourceSha256)
    return { state: "not_applicable", embedded: null, keptAsUploaded: null };
  const variants = external.variants || {};
  const used = post.reel.render?.video?.publicId || null;
  // Imports from before the overlay switch have only the branded version.
  const overlay = variants.branded?.publicId
    ? variants.branded.publicId === used
    : !variants.plain?.publicId;
  const embedded = external.preBranded === true;
  return {
    state: overlay ? "overlay_added" : embedded ? "preserved" : "no_overlay",
    embedded,
    // The very file the client sent, byte for byte.
    keptAsUploaded: Boolean(
      !overlay && used && variants.original?.publicId === used,
    ),
  };
};

const result = (platform, fields) => ({
  platform,
  status: "not_sent",
  title: null,
  description: null,
  hashtags: [],
  tags: [],
  language: null,
  privacy: null,
  url: null,
  externalId: null,
  publishedAt: null,
  plannedAt: null,
  attemptedAt: null,
  error: null,
  skippedReason: null,
  ...fields,
});

// The post still has a publish coming: planned, or running right now.
const isActive = (post) =>
  post.status === "publishing" ||
  ["scheduled", "publishing"].includes(post.publishSchedule?.state);

const plannedAtOf = (post) =>
  post.publishSchedule?.state === "scheduled"
    ? iso(post.publishSchedule.nextAttemptAt || post.publishSchedule.at)
    : null;

const instagramStatus = (post) => {
  const ig = post.publishing?.instagram;
  const schedule = post.publishSchedule?.state;
  if (ig?.status === "published") return "published";
  if (ig?.status === "skipped") return "skipped";
  if (post.status === "publishing" || schedule === "publishing")
    return "publishing";
  if (ig?.status === "failed" && ig.outcome === "uncertain") return "uncertain";
  // A failed try that the server will repeat isn't a final failure.
  if (schedule === "scheduled") return "pending";
  if (ig?.status === "failed" || schedule === "failed") return "failed";
  return "not_sent";
};

const instagramResult = (post) => {
  if (!instagramWanted(post)) return null;
  const ig = post.publishing?.instagram || {};
  const status = instagramStatus(post);
  const lastError =
    status === "published"
      ? null
      : ig.lastError || post.publishSchedule?.lastError;
  return result("instagram", {
    status,
    description: text(post.caption),
    hashtags: hashtagsIn(post.caption),
    url: ig.permalink || post.campaign?.reelPermalink || null,
    externalId: ig.externalId || post.campaign?.reelMediaId || null,
    publishedAt:
      status === "published" ? iso(ig.publishedAt || post.publishedAt) : null,
    plannedAt: status === "pending" ? plannedAtOf(post) : null,
    attemptedAt: iso(lastError?.at),
    error: errorView(lastError),
  });
};

const threadsResult = (post, settings) => {
  const t = post.threads;
  // Posts from before Threads, or with cross-posting off, never went there.
  if (!t?.state && (!isActive(post) || !threadsWanted(post, settings)))
    return null;
  const status = t?.state || "pending";
  const sent = t?.text || threadsText(post.caption).text;
  return result("threads", {
    status,
    description: text(sent),
    hashtags: hashtagsIn(sent),
    url: t?.permalink || post.campaign?.threadsPermalink || null,
    externalId: t?.mediaId || post.campaign?.threadsMediaId || null,
    publishedAt:
      status === "published" ? iso(t.publishedAt || t.verifiedAt) : null,
    plannedAt:
      status === "pending" ? iso(t?.nextAttemptAt) || plannedAtOf(post) : null,
    attemptedAt: iso(t?.lastError?.at),
    error: status === "published" ? null : errorView(t?.lastError),
    skippedReason: status === "skipped" ? t.skippedReason || null : null,
  });
};

const youtubeResult = (post) => {
  const y = post.youtube;
  if (!y?.state && (!isActive(post) || !youtubeWanted(post))) return null;
  const status = y?.state || "pending";
  // What was sent; before the upload, what will be.
  const meta = y?.meta || youtubeMetaOf(post);
  const videoId = y?.videoId || post.campaign?.youtubeVideoId || null;
  return result("youtube", {
    status,
    title: text(meta.title),
    description: text(meta.description),
    hashtags: hashtagsIn(meta.description),
    tags: meta.tags || [],
    language: meta.language || null,
    privacy: y?.privacy || meta.privacy || null,
    url: y?.url || post.campaign?.youtubeUrl || shortsUrl(videoId),
    externalId: videoId,
    publishedAt:
      status === "published" ? iso(y.publishedAt || y.uploadedAt) : null,
    plannedAt:
      status === "pending" ? iso(y?.nextAttemptAt) || plannedAtOf(post) : null,
    attemptedAt: iso(y?.lastError?.at || y?.uploadedAt),
    error: status === "published" ? null : errorView(y?.lastError),
    skippedReason: status === "skipped" ? y.skippedReason || null : null,
  });
};

const WAITING = ["pending", "publishing", "processing", "uncertain"];

// The record's status, only from the platform results:
//   successful  live on every platform it was sent to
//   partial     live on at least one, failed or unfinished on another
//   pending     live nowhere yet, something is planned, running or being
//               checked (an uncertain result is never called a failure)
//   failed      every attempt failed
// null: nothing was ever sent or planned (not a publishing record).
export const overallStatus = (results) => {
  const live = results.filter((r) => r.status === "published").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const waiting = results.filter((r) => WAITING.includes(r.status)).length;
  if (!live && !failed && !waiting) return null;
  if (live) return failed || waiting ? "partial" : "successful";
  return waiting ? "pending" : "failed";
};

const mediaOf = (post) => {
  const gone = new Set(
    (post.cleanup?.deleted || []).map((file) => file.publicId),
  );
  const kept = (file, url) => (url && !gone.has(file?.publicId) ? url : null);
  const reel = post.format === "reel";
  const video = post.reel?.render?.video;
  const thumbnailUrl = kept(post.media, post.media?.imageUrl);
  const previewUrl = reel ? kept(video, video?.url) : thumbnailUrl;
  return {
    kind: reel ? "video" : "image",
    thumbnailUrl,
    previewUrl,
    durationSec: reel ? (video?.durationSec ?? null) : null,
    // The stored copy was deleted after publishing; this record and the
    // live links stay.
    removed: Boolean(
      gone.size &&
      ((post.media?.imageUrl && !thumbnailUrl) ||
        (reel && video?.url && !previewUrl)),
    ),
    removedAt: gone.size ? iso(post.cleanup.finishedAt) : null,
  };
};

const firstOf = (values) => values.filter(Boolean).sort()[0] || null;
const lastOf = (values) => values.filter(Boolean).sort().at(-1) || null;

const finish = (record) => {
  const status = overallStatus(record.platforms);
  if (!status) return null;
  const live = record.platforms.filter((r) => r.status === "published");
  return {
    ...record,
    status,
    // Results still being checked with the platform: don't repost.
    needsCheck: record.platforms.some((r) => r.status === "uncertain"),
    publications: live.length,
    // When it first went live, else its last try or planned time.
    date:
      firstOf(live.map((r) => r.publishedAt)) ||
      lastOf(record.platforms.map((r) => r.attemptedAt)) ||
      firstOf(record.platforms.map((r) => r.plannedAt)) ||
      record.updatedAt ||
      record.createdAt,
  };
};

export const isStudioPost = (post) =>
  post?.campaign?.slot === "studio" ||
  /(^|[^a-z])studio-/.test(String(post?.origin?.contentJob || ""));

const releaseOf = (post) => {
  const automatic =
    post.publishSchedule?.auto === true || post.review?.auto === true;
  return {
    // automatic: published without a review (trusted MCP client); staff: a
    // person approved it. Uploads straight to Instagram are "direct".
    mode: automatic ? "automatic" : "staff",
    scheduled: post.publishSchedule?.mode === "later",
  };
};

export const recordFromPost = (post, { clients, settings } = {}) => {
  const external = post.reel?.external;
  const platforms = [
    instagramResult(post),
    threadsResult(post, settings),
    youtubeResult(post),
  ].filter(Boolean);
  return finish({
    id: String(post._id),
    kind: "post",
    postId: String(post._id),
    title: post.title || "Untitled",
    format: post.format === "reel" ? "reel" : "image",
    topic:
      text(post.campaign?.topic) ||
      text(external?.category) ||
      text(post.campaign?.blogTitle) ||
      text(post.seo?.topic),
    language:
      text(external?.language) ||
      text(post.youtube?.meta?.language) ||
      text(post.youtubeMeta?.language),
    source: sourceOf(
      { integration: post.integration, manual: isStudioPost(post) },
      clients,
    ),
    release: releaseOf(post),
    branding: brandingOf(post),
    media: mediaOf(post),
    story: storyView(post),
    platforms,
    createdAt: iso(post.createdAt),
    updatedAt: iso(post.updatedAt),
  });
};

const ASSET_STATUS = {
  PUBLISHED_VERIFIED: "published",
  CLEANUP_PENDING: "published",
  CLEANED: "published",
  PUBLISHING: "publishing",
  PUBLISH_UNCERTAIN: "uncertain",
  FAILED: "failed",
};
export const HISTORY_ASSET_STATUSES = Object.keys(ASSET_STATUS);

// An image published straight to Instagram with aquakart_publish_instagram
// (no social post): the asset itself is the record.
export const recordFromAsset = (asset, { clients } = {}) => {
  const status = ASSET_STATUS[asset.status];
  // A cleaned upload that was never published isn't a publication.
  if (!status || (status === "published" && !asset.instagramMediaId))
    return null;
  const removed = asset.status === "CLEANED";
  const url = removed ? null : asset.deliveryUrl || asset.secureUrl || null;
  const reel = asset.mediaType === "REELS";
  const caption = text(asset.caption);
  const line = caption?.split("\n").find((part) => part.trim());
  return finish({
    id: asset.assetId,
    kind: "direct",
    postId: null,
    title: line ? line.trim().slice(0, 100) : "Instagram post",
    format: reel ? "reel" : "image",
    topic: null,
    language: null,
    source: sourceOf({ integration: { clientId: asset.clientId } }, clients),
    release: { mode: "direct", scheduled: false },
    branding: { state: "not_applicable", embedded: null, keptAsUploaded: null },
    media: {
      kind: reel ? "video" : "image",
      thumbnailUrl: reel ? null : url,
      previewUrl: url,
      durationSec: null,
      removed,
      removedAt: removed ? iso(asset.cleanedAt) : null,
    },
    story: null,
    platforms: [
      result("instagram", {
        status,
        description: caption,
        hashtags: hashtagsIn(caption),
        url: asset.permalink || null,
        externalId: asset.instagramMediaId || null,
        publishedAt:
          status === "published"
            ? iso(asset.publishedAt || asset.verifiedAt)
            : null,
        attemptedAt: iso(asset.lastError?.at || asset.publishAttemptAt),
        error: status === "published" ? null : errorView(asset.lastError),
      }),
    ],
    createdAt: iso(asset.createdAt),
    updatedAt: iso(asset.updatedAt),
  });
};
