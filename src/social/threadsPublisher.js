import { BlogToolError } from "../services/mcp/errors.js";
import { errorRecord } from "../services/mcp/metaErrors.js";
import { threadsMediaFor, threadsText } from "./threadsText.js";

// Cross-posts a published Instagram post (picture or Reel video) to Threads
// with the same caption, tracked on its own (post.threads): a Threads
// failure never touches the Instagram post and Instagram is never published
// again for it. Same never-twice rules as the Story publisher:
// - the container id is saved before anything else happens with it;
// - a saved media id means it is published: only verify;
// - a container whose status is PUBLISHED without a saved media id (crash or
//   timeout after threads_publish) is matched against the account's recent
//   Threads posts; if that's not conclusive the state becomes "uncertain"
//   and waits for a person instead of posting again;
// - an expired/failed container gets a fresh one;
// - "published" needs evidence: Threads returns the post for that id.
//
// States: pending → publishing → published | failed | uncertain, or skipped
// (cross-posting off / skipped by a person). Cleanup waits for published or
// skipped.

export const MAX_THREADS_ATTEMPTS = 6;
const LEASE_MS = 10 * 60 * 1000;
const POLL_MS = 5000;
const POLL_TRIES = 24; // ~2 minutes of container processing per attempt
const RETRYABLE = new Set([
  "META_TIMEOUT",
  "META_UNREACHABLE",
  "META_UNAVAILABLE",
  "META_RATE_LIMITED",
  "THREADS_CONTAINER_PROCESSING",
  "THREADS_UNVERIFIED",
]);

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const createThreadsPublisher = ({
  store,
  graph,
  auth,
  clock = () => new Date(),
  sleep = sleepDefault,
  notify = async () => {},
  onDone = async () => {},
  log = console,
}) => {
  const set = (postId, expected, fields) =>
    store.updateSocialPost(postId, expected, { $set: fields });
  const owned = { "threads.state": "publishing" };

  const verified = async (postId, mediaId) => {
    const media = await graph.getMedia(mediaId).catch(() => null);
    if (String(media?.id || "") !== mediaId) {
      await set(postId, owned, { "threads.mediaId": mediaId }).catch(() => {});
      throw Object.assign(
        new BlogToolError(
          "THREADS_UNVERIFIED",
          "Posted to Threads but Threads hasn't confirmed it yet; it is checked again (not posted again)",
        ),
        { retryable: true },
      );
    }
    await set(postId, owned, {
      "threads.state": "published",
      "threads.mediaId": mediaId,
      "threads.permalink": media.permalink || null,
      "threads.publishedAt": media.timestamp
        ? new Date(media.timestamp)
        : clock(),
      "threads.verifiedAt": clock(),
      "threads.lockedUntil": null,
      "threads.lastError": null,
      "campaign.threadsMediaId": mediaId,
      "campaign.threadsPermalink": media.permalink || null,
    });
    return { state: "published", mediaId, permalink: media.permalink || null };
  };

  const reconcile = async (userId, threads) => {
    const since = new Date(threads.containerCreatedAt || 0).getTime() - 60000;
    const recent = await graph.recentPosts(userId, 10);
    const match = recent
      .filter((item) => new Date(item.timestamp).getTime() >= since)
      .filter((item) => item.media_type === threads.mediaType);
    return match.length === 1 ? String(match[0].id) : null;
  };

  const waitForContainer = async (containerId) => {
    for (let index = 0; index < POLL_TRIES; index += 1) {
      const result = await graph.getContainer(containerId);
      const status = result?.status;
      if (["FINISHED", "PUBLISHED", "ERROR", "EXPIRED"].includes(status))
        return { status, message: result?.error_message || null };
      await sleep(POLL_MS);
    }
    return { status: "IN_PROGRESS" };
  };

  const uncertain = async (postId) => {
    await set(postId, owned, {
      "threads.state": "uncertain",
      "threads.lockedUntil": null,
      "threads.lastError": {
        code: "THREADS_UNCERTAIN",
        message:
          "Threads says the post was published but it couldn't be matched; check Threads before retrying",
        at: clock(),
      },
    });
    return { state: "uncertain" };
  };

  const publishOne = async (post) => {
    const postId = String(post._id);
    const threads = post.threads || {};
    if (threads.mediaId) return verified(postId, threads.mediaId);

    const ready = await auth.publishReadiness();
    if (!ready.ok) throw new BlogToolError(ready.code, ready.message);
    const userId = ready.userId;

    let containerId = threads.containerId || null;
    if (containerId) {
      const status = await graph
        .getContainer(containerId)
        .then((s) => s?.status)
        .catch((error) => {
          if (error?.code === "META_NOT_FOUND") return "EXPIRED";
          throw error;
        });
      if (status === "PUBLISHED") {
        const mediaId = await reconcile(userId, threads);
        return mediaId ? verified(postId, mediaId) : uncertain(postId);
      }
      if (status === "ERROR" || status === "EXPIRED") containerId = null;
    }

    if (!containerId) {
      const media = threadsMediaFor(post);
      if (!media)
        throw new BlogToolError(
          "THREADS_MEDIA_MISSING",
          post.format === "reel"
            ? "The Reel's video is no longer stored, so it can't go to Threads"
            : "The post's picture is no longer stored, so it can't go to Threads",
        );
      const { text, shortened } = threadsText(post.caption);
      containerId = await graph.createContainer({ userId, ...media, text });
      const createdAt = clock();
      await set(postId, owned, {
        "threads.containerId": containerId,
        "threads.containerCreatedAt": createdAt,
        "threads.mediaType": media.mediaType,
        "threads.text": text,
        "threads.textShortened": shortened,
        "threads.accountId": userId,
      });
      threads.containerCreatedAt = createdAt;
      threads.mediaType = media.mediaType;
    }

    const { status, message } = await waitForContainer(containerId);
    if (status === "PUBLISHED") {
      const mediaId = await reconcile(userId, threads);
      return mediaId ? verified(postId, mediaId) : uncertain(postId);
    }
    if (status === "ERROR" || status === "EXPIRED") {
      await set(postId, owned, { "threads.containerId": null });
      throw Object.assign(
        new BlogToolError(
          "THREADS_CONTAINER_FAILED",
          "Threads couldn't process the media",
        ),
        { meta: { containerStatus: message || status, step: "processing" } },
      );
    }
    if (status !== "FINISHED")
      throw Object.assign(
        new BlogToolError(
          "THREADS_CONTAINER_PROCESSING",
          "Threads is still processing the media",
        ),
        { retryable: true },
      );
    const mediaId = await graph.publishContainer({ userId, containerId });
    await set(postId, owned, { "threads.mediaId": mediaId });
    return verified(postId, mediaId);
  };

  return {
    // Called once the Instagram post is published (afterPublished). Only
    // posts without a Threads state get one: never queued twice.
    async queue(postId, { enabled, reason }) {
      await store.updateSocialPost(
        postId,
        { "threads.state": null },
        {
          $set: enabled
            ? {
                threads: {
                  state: "pending",
                  attempts: 0,
                  nextAttemptAt: clock(),
                },
              }
            : {
                threads: {
                  state: "skipped",
                  attempts: 0,
                  skippedReason: reason || "cross_post_off",
                },
              },
        },
      );
    },

    // A person retries a failed/uncertain Threads post (never Instagram).
    async retry(postId) {
      const post = await store.findSocialPost(postId);
      if (!post) throw new BlogToolError("SOCIAL_POST_NOT_FOUND", "No post");
      if (post.status !== "published")
        throw new BlogToolError(
          "THREADS_NOT_RETRYABLE",
          "Publish the post to Instagram first",
        );
      const state = post.threads?.state || null;
      if (state && !["failed", "uncertain", "skipped"].includes(state))
        throw new BlogToolError(
          "THREADS_NOT_RETRYABLE",
          "Only a failed, uncertain or skipped Threads post can be sent again",
          { state },
        );
      if (post.threads?.mediaId && state !== "uncertain")
        throw new BlogToolError(
          "THREADS_ALREADY_PUBLISHED",
          "It is already on Threads",
        );
      return store.updateSocialPost(
        postId,
        state ? { "threads.state": state } : { "threads.state": null },
        {
          $set: {
            "threads.state": "pending",
            "threads.attempts": 0,
            "threads.nextAttemptAt": clock(),
            "threads.lastError": null,
            "threads.skippedReason": null,
            // A person checked Threads: an uncertain container is not reused
            // (it may be published), a new one is made.
            ...(state === "uncertain"
              ? { "threads.containerId": null, "threads.mediaId": null }
              : {}),
          },
        },
      );
    },

    // A person gives up on Threads for this post (lets cleanup proceed).
    async skip(postId) {
      const post = await store.findSocialPost(postId);
      if (!post) throw new BlogToolError("SOCIAL_POST_NOT_FOUND", "No post");
      const state = post.threads?.state || null;
      if (!["pending", "failed", "uncertain"].includes(state))
        throw new BlogToolError(
          "THREADS_NOT_SKIPPABLE",
          "Only a waiting, failed or uncertain Threads post can be skipped",
          { state },
        );
      const updated = await store.updateSocialPost(
        postId,
        { "threads.state": state },
        {
          $set: {
            "threads.state": "skipped",
            "threads.skippedReason": "skipped_by_staff",
            "threads.lockedUntil": null,
          },
        },
      );
      if (updated) await onDone(postId).catch(() => {});
      return updated;
    },

    async publishDue({ max = 3 } = {}) {
      const summary = { published: 0, retrying: 0, failed: 0, uncertain: 0 };
      for (let index = 0; index < max; index += 1) {
        const now = clock();
        const post = await store.claimDueThreads(
          now,
          new Date(now.getTime() + LEASE_MS),
        );
        if (!post) break;
        const postId = String(post._id);
        try {
          const result = await publishOne(post);
          if (result.state === "published") {
            summary.published += 1;
            await notify({
              type: "threads_published",
              post,
              permalink: result.permalink,
            }).catch(() => {});
            await onDone(postId).catch(() => {});
          } else summary.uncertain += 1;
          log.log?.(
            JSON.stringify({
              event: "social.threads.publish",
              postId,
              ok: result.state === "published",
              state: result.state,
            }),
          );
        } catch (caught) {
          const code = caught?.code || "THREADS_FAILED";
          const attempts = post.threads?.attempts || 1;
          const retry =
            (RETRYABLE.has(code) || caught?.retryable === true) &&
            attempts < MAX_THREADS_ATTEMPTS;
          const error = errorRecord(
            caught?.code ? caught : { code, message: "Threads post failed" },
            { at: clock() },
          );
          error.retryable = retry;
          const finalState =
            code === "THREADS_UNVERIFIED" ||
            code === "THREADS_PUBLISH_UNCERTAIN"
              ? "uncertain"
              : "failed";
          await set(
            postId,
            owned,
            retry
              ? {
                  "threads.state": "pending",
                  "threads.nextAttemptAt": new Date(
                    clock().getTime() +
                      Math.min(2 ** attempts * 60000, 30 * 60000),
                  ),
                  "threads.lockedUntil": null,
                  "threads.lastError": error,
                }
              : {
                  "threads.state": finalState,
                  "threads.lockedUntil": null,
                  "threads.lastError": error,
                },
          ).catch(() => {});
          log.error?.(
            JSON.stringify({
              event: "social.threads.publish",
              postId,
              ok: false,
              code,
              retry,
            }),
          );
          if (retry) summary.retrying += 1;
          else {
            summary.failed += 1;
            await notify({ type: "threads_failed", post, error }).catch(
              () => {},
            );
          }
        }
      }
      return summary;
    },
  };
};
