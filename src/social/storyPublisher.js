import { BlogToolError } from "../services/mcp/errors.js";
import { storyView } from "./views.js";
import { errorRecord } from "../services/mcp/metaErrors.js";

export { storyView };

// Publishes a published Reel's video again as an Instagram Story (the same
// MP4 with its audio), tracked on its own (post.story) so a Story failure
// never touches the Reel and the Reel is never published twice.
//
// Never-twice rules for the Story itself:
// - the container id is saved before anything else happens with it;
// - a saved media id means it is published: only verify;
// - a saved container whose status is PUBLISHED but no media id (crash or
//   timeout after media_publish) is reconciled from the account's live
//   Stories; if it can't be matched the Story becomes "uncertain" and waits
//   for a person instead of being posted again;
// - an expired/failed container (not published) gets a fresh one;
// - "verified" needs evidence: Instagram returns the media for that id.
//   Until it does the Story is retried as STORY_UNVERIFIED (verify only,
//   never re-posted) and ends "uncertain" if it never confirms.
//
// States: pending → publishing → verified | failed | uncertain
// (plus "skipped" when Stories are off for that post).

export const MAX_STORY_ATTEMPTS = 6;
const STORY_LEASE_MS = 10 * 60 * 1000;
const POLL_MS = 5000;
const POLL_TRIES = 18; // ~90 s of container processing per attempt
const RETRYABLE = new Set([
  "META_TIMEOUT",
  "META_UNREACHABLE",
  "META_UNAVAILABLE",
  "META_RATE_LIMITED",
  "CONTAINER_PROCESSING",
]);

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const createStoryPublisher = ({
  store,
  graph,
  clock = () => new Date(),
  sleep = sleepDefault,
  notify = async () => {},
  log = console,
}) => {
  const set = (postId, expected, fields) =>
    store.updateSocialPost(postId, expected, { $set: fields });
  const owned = { "story.state": "publishing" };

  const verified = async (postId, mediaId, extra = {}) => {
    const media = await graph.getMedia(mediaId).catch(() => null);
    if (media?.id !== mediaId) {
      await set(postId, owned, { "story.mediaId": mediaId, ...extra }).catch(
        () => {},
      );
      throw Object.assign(
        new BlogToolError(
          "STORY_UNVERIFIED",
          "The Story was posted but Instagram hasn't confirmed it yet; it is checked again (not posted again)",
        ),
        { retryable: true },
      );
    }
    await set(postId, owned, {
      "story.state": "verified",
      "story.mediaId": mediaId,
      "story.publishedAt": media?.timestamp
        ? new Date(media.timestamp)
        : clock(),
      "story.verifiedAt": clock(),
      "story.lockedUntil": null,
      "story.lastError": null,
      ...extra,
    });
    return { state: "verified", mediaId };
  };

  // Matches a published container to the account's live Stories by time.
  // A Reel's Story is a VIDEO on Instagram, a picture post's an IMAGE.
  const liveTypeOf = (post) => (post.format === "reel" ? "VIDEO" : "IMAGE");
  const reconcile = async (story, mediaType = "VIDEO") => {
    const since = new Date(story.containerCreatedAt || 0).getTime() - 60000;
    const live = await graph.recentStories();
    const match = live
      .filter((item) => new Date(item.timestamp).getTime() >= since)
      .filter((item) => item.media_type === mediaType)
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    return match.length === 1 ? match[0].id : null;
  };

  const waitForContainer = async (containerId) => {
    for (let index = 0; index < POLL_TRIES; index += 1) {
      const status = await graph.getContainer(containerId);
      const code = status?.status_code;
      if (code === "FINISHED" || code === "PUBLISHED") return code;
      if (code === "ERROR" || code === "EXPIRED") return code;
      await sleep(POLL_MS);
    }
    return "IN_PROGRESS";
  };

  const publishOne = async (post) => {
    const postId = String(post._id);
    const story = post.story || {};
    if (story.mediaId) return verified(postId, story.mediaId);

    let containerId = story.containerId || null;
    if (containerId) {
      const status = await graph
        .getContainer(containerId)
        .then((s) => s?.status_code)
        .catch((error) => {
          if (error?.code === "META_NOT_FOUND") return "EXPIRED";
          throw error;
        });
      if (status === "PUBLISHED") {
        const mediaId = await reconcile(story, liveTypeOf(post));
        if (mediaId) return verified(postId, mediaId);
        await set(postId, owned, {
          "story.state": "uncertain",
          "story.lockedUntil": null,
          "story.lastError": {
            code: "STORY_UNCERTAIN",
            message:
              "Meta says the Story was published but it couldn't be matched; check Instagram before retrying",
            at: clock(),
          },
        });
        return { state: "uncertain" };
      }
      if (status === "ERROR" || status === "EXPIRED") containerId = null;
    }

    // Reels: the rendered video. Picture posts: the post's picture, or the
    // full 9:16 Reel artwork when the feed got its 4:5 version (Stories are
    // 9:16).
    const isReel = post.format === "reel";
    const videoUrl = isReel ? post.reel?.render?.video?.url : null;
    const imageUrl = isReel
      ? null
      : post.reelArtwork?.imageUrl || post.media?.imageUrl;
    if (!videoUrl && !imageUrl)
      throw new BlogToolError(
        isReel ? "STORY_VIDEO_MISSING" : "STORY_IMAGE_MISSING",
        isReel
          ? "The Reel's video is no longer stored, so the Story can't be made"
          : "The post's picture is no longer stored, so the Story can't be made",
      );
    if (!containerId) {
      containerId = await graph.createContainer({
        mediaType: "STORIES",
        ...(videoUrl ? { videoUrl } : { imageUrl }),
      });
      await set(postId, owned, {
        "story.containerId": containerId,
        "story.containerCreatedAt": clock(),
      });
      story.containerCreatedAt = clock();
    }
    const status = await waitForContainer(containerId);
    if (status === "PUBLISHED") {
      const mediaId = await reconcile(story, liveTypeOf(post));
      if (mediaId) return verified(postId, mediaId);
    }
    if (status === "ERROR" || status === "EXPIRED") {
      await set(postId, owned, { "story.containerId": null });
      throw new BlogToolError(
        "STORY_CONTAINER_FAILED",
        "Instagram couldn't process the Story video",
      );
    }
    if (status !== "FINISHED")
      throw Object.assign(
        new BlogToolError(
          "CONTAINER_PROCESSING",
          "Instagram is still processing the Story video",
        ),
        { retryable: true },
      );
    const mediaId = await graph.publishContainer(containerId);
    await set(postId, owned, { "story.mediaId": mediaId });
    return verified(postId, mediaId);
  };

  return {
    storyView,

    // Called right after the Reel is published (and verified).
    async queue(postId, { enabled }) {
      await store.updateSocialPost(
        postId,
        { "story.state": null },
        {
          $set: enabled
            ? {
                story: {
                  state: "pending",
                  attempts: 0,
                  nextAttemptAt: clock(),
                },
              }
            : { story: { state: "skipped", attempts: 0 } },
        },
      );
    },

    // Retry of a failed/uncertain Story, by a person (never the Reel).
    async retry(postId) {
      const post = await store.findSocialPost(postId);
      if (!post) throw new BlogToolError("SOCIAL_POST_NOT_FOUND", "No post");
      if (!["failed", "uncertain"].includes(post.story?.state))
        throw new BlogToolError(
          "STORY_NOT_RETRYABLE",
          "Only a failed or uncertain Story can be retried",
          { state: post.story?.state || null },
        );
      return store.updateSocialPost(
        postId,
        { "story.state": post.story.state },
        {
          $set: {
            "story.state": "pending",
            "story.attempts": 0,
            "story.nextAttemptAt": clock(),
            "story.lastError": null,
            // A person checked Instagram: an uncertain container is not
            // reused (it may be published), a new one is made.
            ...(post.story.state === "uncertain"
              ? { "story.containerId": null }
              : {}),
          },
        },
      );
    },

    async publishDue({ max = 3 } = {}) {
      const summary = { verified: 0, retrying: 0, failed: 0, uncertain: 0 };
      for (let index = 0; index < max; index += 1) {
        const now = clock();
        const post = await store.claimDueStory(
          now,
          new Date(now.getTime() + STORY_LEASE_MS),
        );
        if (!post) break;
        const postId = String(post._id);
        try {
          const result = await publishOne(post);
          if (result.state === "verified") {
            summary.verified += 1;
            await notify({ type: "story_published", post }).catch(() => {});
          } else summary.uncertain += 1;
        } catch (caught) {
          const code = caught?.code || "STORY_FAILED";
          const attempts = post.story?.attempts || 1;
          const retry =
            (RETRYABLE.has(code) || caught?.retryable === true) &&
            attempts < MAX_STORY_ATTEMPTS;
          const error = errorRecord(
            caught?.code ? caught : { code, message: "Story failed" },
            { at: clock() },
          );
          error.retryable = retry;
          // Posted but never confirmed: uncertain, not failed (a person
          // checks Instagram before retrying).
          const finalState =
            code === "STORY_UNVERIFIED" ? "uncertain" : "failed";
          await set(
            postId,
            owned,
            retry
              ? {
                  "story.state": "pending",
                  "story.nextAttemptAt": new Date(
                    clock().getTime() +
                      Math.min(2 ** attempts * 60000, 30 * 60000),
                  ),
                  "story.lockedUntil": null,
                  "story.lastError": error,
                }
              : {
                  "story.state": finalState,
                  "story.lockedUntil": null,
                  "story.lastError": error,
                },
          ).catch(() => {});
          log.error?.(
            JSON.stringify({
              event: "social.story.publish",
              postId,
              ok: false,
              code,
              retry,
            }),
          );
          if (retry) summary.retrying += 1;
          else {
            summary.failed += 1;
            await notify({ type: "story_failed", post, error }).catch(() => {});
          }
        }
      }
      return summary;
    },
  };
};
