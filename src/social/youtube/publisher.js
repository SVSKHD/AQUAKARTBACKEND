import { BlogToolError } from "../../services/mcp/errors.js";
import { errorRecord } from "../../services/mcp/metaErrors.js";
import { insertBody, shortsUrl, youtubeMetaOf } from "./metadata.js";

// Publishes a Reel's video to YouTube as a Short, tracked on its own
// (post.youtube): a YouTube failure never touches Instagram or Threads, and
// they are never published again for it. Same never-twice rules as Threads:
// - the resumable session URL is saved before any byte is sent; a retry
//   asks that session where it stands (a finished session returns the
//   video) and only sends what is missing; an expired session that never
//   finished gets a new one;
// - a saved video id means it is uploaded: only verify (videos.list);
// - "published" needs YouTube's word: uploadStatus processed. Uploaded but
//   still processing waits ("processing" with a retry), rejected/failed is
//   failed with YouTube's reason.
// The same MP4 the Reel publishes (pre-branded uploads: the file as sent,
// without the CRM overlay) is sent unchanged: never re-encoded here.
//
// States: pending → publishing → processing → published | failed |
// uncertain, or skipped (not selected / not a video / skipped by a person).

export const MAX_YOUTUBE_ATTEMPTS = 6;
const LEASE_MS = 15 * 60 * 1000;
const PROCESSING_RECHECK_MS = 2 * 60 * 1000;
const QUOTA_RETRY_MS = 60 * 60 * 1000;
const MAX_BYTES = 256 * 1024 * 1024;
const RETRYABLE = new Set([
  "YOUTUBE_UNREACHABLE",
  "YOUTUBE_UNAVAILABLE",
  "YOUTUBE_AUTH_FAILED",
  "YOUTUBE_QUOTA_EXCEEDED",
  "YOUTUBE_PROCESSING",
  "YOUTUBE_UPLOAD_INCOMPLETE",
  "YOUTUBE_MEDIA_UNREACHABLE",
]);

export const youtubeVideoOf = (post) => {
  if (post?.format !== "reel") return null;
  // The video in use (= what Instagram / Threads publish; for imported
  // Reels the version the overlay switch picked).
  const video = post.reel?.render?.video || null;
  return video?.url ? video : null;
};

const defaultDownload = async (url) => {
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(5 * 60 * 1000) });
  } catch {
    throw Object.assign(
      new BlogToolError(
        "YOUTUBE_MEDIA_UNREACHABLE",
        "Couldn't read the stored video",
      ),
      { retryable: true },
    );
  }
  if (!response.ok)
    throw new BlogToolError(
      "YOUTUBE_MEDIA_MISSING",
      "The Reel's video is no longer stored, so it can't go to YouTube",
    );
  return Buffer.from(await response.arrayBuffer());
};

export const createYoutubePublisher = ({
  store,
  api,
  auth,
  download = defaultDownload,
  clock = () => new Date(),
  notify = async () => {},
  onDone = async () => {},
  log = console,
}) => {
  const set = (postId, expected, fields) =>
    store.updateSocialPost(postId, expected, { $set: fields });
  const owned = { "youtube.state": "publishing" };

  // A saved video id: is it there, processed, rejected?
  const verify = async (postId, token, videoId) => {
    const video = await api.getVideo(token, videoId);
    if (!video) {
      throw Object.assign(
        new BlogToolError(
          "YOUTUBE_UNVERIFIED",
          "Uploaded to YouTube but YouTube doesn't show the video yet; it is checked again (not uploaded again)",
        ),
        { retryable: true },
      );
    }
    const upload = video.status?.uploadStatus || null;
    const processing = video.processingDetails?.processingStatus || null;
    if (upload === "rejected" || upload === "failed" || upload === "deleted") {
      const reason =
        video.status?.rejectionReason || video.status?.failureReason || upload;
      await set(postId, owned, {
        "youtube.uploadStatus": upload,
        "youtube.processingStatus": processing,
      }).catch(() => {});
      throw Object.assign(
        new BlogToolError(
          upload === "rejected"
            ? "YOUTUBE_REJECTED"
            : "YOUTUBE_PROCESSING_FAILED",
          `YouTube ${upload === "rejected" ? "rejected" : "couldn't process"} the video (${reason})`,
        ),
        { meta: { reason } },
      );
    }
    if (upload !== "processed") {
      await set(postId, owned, {
        "youtube.uploadStatus": upload,
        "youtube.processingStatus": processing,
      }).catch(() => {});
      throw Object.assign(
        new BlogToolError(
          "YOUTUBE_PROCESSING",
          "YouTube is still processing the video",
        ),
        { retryable: true, processing: true },
      );
    }
    const at = clock();
    await set(postId, owned, {
      "youtube.state": "published",
      "youtube.videoId": videoId,
      "youtube.url": shortsUrl(videoId),
      "youtube.uploadStatus": upload,
      "youtube.processingStatus": processing,
      "youtube.privacy": video.status?.privacyStatus || null,
      "youtube.publishedAt": video.snippet?.publishedAt
        ? new Date(video.snippet.publishedAt)
        : at,
      "youtube.verifiedAt": at,
      "youtube.lockedUntil": null,
      "youtube.lastError": null,
      "campaign.youtubeVideoId": videoId,
      "campaign.youtubeUrl": shortsUrl(videoId),
    });
    return { state: "published", videoId, url: shortsUrl(videoId) };
  };

  const saveVideoId = async (postId, video) => {
    const videoId = String(video?.id || "");
    if (!videoId)
      throw new BlogToolError(
        "YOUTUBE_UPLOAD_FAILED",
        "YouTube finished the upload but sent no video id",
      );
    await set(postId, owned, {
      "youtube.videoId": videoId,
      "youtube.url": shortsUrl(videoId),
      "youtube.sessionUrl": null,
      "youtube.uploadedAt": clock(),
      "youtube.uploadStatus": video.status?.uploadStatus || "uploaded",
    });
    return videoId;
  };

  const publishOne = async (post) => {
    const postId = String(post._id);
    const youtube = post.youtube || {};
    const ready = await auth.publishReadiness();
    if (!ready.ok)
      throw Object.assign(new BlogToolError(ready.code, ready.message), {
        retryable: false,
      });
    const token = await auth.accessToken();
    if (youtube.videoId) return verify(postId, token, youtube.videoId);

    const video = youtubeVideoOf(post);
    if (!video)
      throw new BlogToolError(
        "YOUTUBE_MEDIA_MISSING",
        "Only a Reel's video can go to YouTube, and it is no longer stored",
      );
    const buffer = await download(video.url);
    if (!buffer?.length || buffer.length > MAX_BYTES)
      throw new BlogToolError(
        "YOUTUBE_MEDIA_MISSING",
        "The stored video is empty or too large for YouTube",
      );

    let sessionUrl = youtube.sessionUrl || null;
    let offset = 0;
    if (sessionUrl) {
      const where = await api.uploadStatus(token, sessionUrl, buffer.length);
      if (where.done) {
        const videoId = await saveVideoId(postId, where.video);
        return verify(postId, token, videoId);
      }
      if (where.expired) sessionUrl = null;
      else offset = where.next || 0;
    }
    if (!sessionUrl) {
      const meta = youtubeMetaOf(post);
      sessionUrl = await api.startUpload(token, {
        metadata: insertBody(meta),
        bytes: buffer.length,
        notifySubscribers: meta.notifySubscribers,
      });
      // Saved before any byte is sent: a crash resumes this session.
      await set(postId, owned, {
        "youtube.sessionUrl": sessionUrl,
        "youtube.sessionStartedAt": clock(),
        "youtube.bytes": buffer.length,
        "youtube.meta": meta,
        "youtube.channelId": ready.channelId || null,
      });
      offset = 0;
    }
    const sent = await api.uploadBytes(token, sessionUrl, buffer, offset);
    if (sent.expired) {
      await set(postId, owned, { "youtube.sessionUrl": null }).catch(() => {});
      throw Object.assign(
        new BlogToolError(
          "YOUTUBE_UPLOAD_INCOMPLETE",
          "The YouTube upload session expired; a new one is started",
        ),
        { retryable: true },
      );
    }
    if (!sent.done)
      throw Object.assign(
        new BlogToolError(
          "YOUTUBE_UPLOAD_INCOMPLETE",
          "YouTube didn't receive the whole video; the rest is sent on the next try",
        ),
        { retryable: true },
      );
    const videoId = await saveVideoId(postId, sent.video);
    return verify(postId, token, videoId);
  };

  return {
    // At the start of publishing (and again after Instagram, harmless):
    // only posts without a YouTube state get one: never queued twice.
    async queue(postId, { enabled, reason }) {
      await store.updateSocialPost(
        postId,
        { "youtube.state": null },
        {
          $set: enabled
            ? {
                youtube: {
                  state: "pending",
                  attempts: 0,
                  nextAttemptAt: clock(),
                },
              }
            : {
                youtube: {
                  state: "skipped",
                  attempts: 0,
                  skippedReason: reason || "not_selected",
                },
              },
        },
      );
    },

    // A person (or an MCP client) retries a failed / uncertain YouTube
    // upload. Instagram and Threads are never touched.
    async retry(postId) {
      const post = await store.findSocialPost(postId);
      if (!post) throw new BlogToolError("SOCIAL_POST_NOT_FOUND", "No post");
      const state = post.youtube?.state || null;
      if (!["failed", "uncertain", "skipped"].includes(state))
        throw new BlogToolError(
          "YOUTUBE_NOT_RETRYABLE",
          "Only a failed, uncertain or skipped YouTube upload can be sent again",
          { state },
        );
      if (!youtubeVideoOf(post))
        throw new BlogToolError(
          "YOUTUBE_MEDIA_MISSING",
          "Only a Reel with a stored video can go to YouTube",
        );
      const rejected = ["rejected", "failed", "deleted"].includes(
        post.youtube?.uploadStatus,
      );
      return store.updateSocialPost(
        postId,
        { "youtube.state": state },
        {
          $set: {
            "youtube.state": "pending",
            "youtube.attempts": 0,
            "youtube.nextAttemptAt": clock(),
            "youtube.lastError": null,
            "youtube.skippedReason": null,
            // A rejected / failed video is gone for good: a new upload.
            // Otherwise the saved video id or session is reused (verify /
            // resume), so a retry never uploads twice.
            ...(rejected
              ? {
                  "youtube.videoId": null,
                  "youtube.url": null,
                  "youtube.sessionUrl": null,
                  "youtube.uploadStatus": null,
                }
              : {}),
          },
        },
      );
    },

    async skip(postId) {
      const post = await store.findSocialPost(postId);
      if (!post) throw new BlogToolError("SOCIAL_POST_NOT_FOUND", "No post");
      const state = post.youtube?.state || null;
      if (!["pending", "failed", "uncertain"].includes(state))
        throw new BlogToolError(
          "YOUTUBE_NOT_SKIPPABLE",
          "Only a waiting, failed or uncertain YouTube upload can be skipped",
          { state },
        );
      const updated = await store.updateSocialPost(
        postId,
        { "youtube.state": state },
        {
          $set: {
            "youtube.state": "skipped",
            "youtube.skippedReason": "skipped_by_staff",
            "youtube.lockedUntil": null,
          },
        },
      );
      if (updated) await onDone(postId).catch(() => {});
      return updated;
    },

    async publishDue({ max = 2 } = {}) {
      const summary = { published: 0, processing: 0, retrying: 0, failed: 0 };
      for (let index = 0; index < max; index += 1) {
        const now = clock();
        const post = await store.claimDueYoutube(
          now,
          new Date(now.getTime() + LEASE_MS),
        );
        if (!post) break;
        const postId = String(post._id);
        try {
          const result = await publishOne(post);
          summary.published += 1;
          await notify({
            type: "youtube_published",
            post,
            url: result.url,
          }).catch(() => {});
          await onDone(postId).catch(() => {});
          log.log?.(
            JSON.stringify({
              event: "social.youtube.publish",
              postId,
              ok: true,
              videoId: result.videoId,
            }),
          );
        } catch (caught) {
          const code = caught?.code || "YOUTUBE_FAILED";
          const attempts = post.youtube?.attempts || 1;
          const processing = caught?.processing === true;
          // Processing checks don't use up attempts meant for failures.
          const retry =
            (RETRYABLE.has(code) || caught?.retryable === true) &&
            (processing ? attempts < 60 : attempts < MAX_YOUTUBE_ATTEMPTS);
          const error = errorRecord(
            caught?.code ? caught : { code, message: "YouTube upload failed" },
            { at: clock() },
          );
          error.retryable = retry;
          const delay = processing
            ? PROCESSING_RECHECK_MS
            : code === "YOUTUBE_QUOTA_EXCEEDED"
              ? QUOTA_RETRY_MS
              : Math.min(2 ** attempts * 60000, 30 * 60000);
          const finalState =
            code === "YOUTUBE_UNVERIFIED" ? "uncertain" : "failed";
          await set(
            postId,
            owned,
            retry
              ? {
                  "youtube.state": processing ? "processing" : "pending",
                  "youtube.nextAttemptAt": new Date(clock().getTime() + delay),
                  "youtube.lockedUntil": null,
                  "youtube.lastError": processing ? null : error,
                }
              : {
                  "youtube.state": finalState,
                  "youtube.lockedUntil": null,
                  "youtube.lastError": error,
                },
          ).catch(() => {});
          log[processing ? "log" : "error"]?.(
            JSON.stringify({
              event: "social.youtube.publish",
              postId,
              ok: false,
              code,
              retry,
            }),
          );
          if (processing) summary.processing += 1;
          else if (retry) summary.retrying += 1;
          else {
            summary.failed += 1;
            await notify({ type: "youtube_failed", post, error }).catch(
              () => {},
            );
          }
        }
      }
      return summary;
    },
  };
};
