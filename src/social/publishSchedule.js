import { BlogToolError } from "../services/mcp/errors.js";
import { revisionOf } from "../services/mcp/socialTools.js";
import { errorRecord } from "../services/mcp/metaErrors.js";
import {
  instagramWanted,
  publishBlockers,
  reelVideoReady,
  scheduleView,
} from "./views.js";

export { publishBlockers, scheduleView };

// Publish now / Schedule / Reschedule / Cancel for approved social posts,
// and the "social-scheduled-publish" job that publishes due ones.
//
// Only an explicit instruction is ever published: from a person
// (publishSchedule.state = "scheduled", set here with social.review +
// instagram.publish), or from automatic publishing (publishSchedule.auto,
// set by an MCP client with social:autopublish while Settings →
// social.autoPublish.enabled is on; checked again before it goes out). The
// older informational scheduledFor field never is. Editing,
// rejecting or changing the Reel cancels the instruction. Publishing goes
// through socialTools.publishSocialPost, which owns the never-twice
// Instagram flow, so a retry after a crash or an unclear Meta answer is
// reconciled instead of posting again. Times are stored in UTC; the CRM
// shows Asia/Kolkata.

export const MAX_PUBLISH_ATTEMPTS = 6;
const PUBLISH_LEASE_MS = 20 * 60 * 1000;
const MIN_LEAD_MS = 60 * 1000;
const MAX_AHEAD_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_HISTORY = 40;
const RETRYABLE = new Set([
  "META_TIMEOUT",
  "META_UNREACHABLE",
  "META_UNAVAILABLE",
  "META_RATE_LIMITED",
  "CONTAINER_PROCESSING",
  // CONTAINER_FAILED is retried only when marked retryable (an expired
  // container or Meta failing to fetch the media): re-sending a video Meta
  // couldn't process doesn't help (corrective renders come in M2).
  "PUBLISH_UNCERTAIN",
  "PUBLISH_UNVERIFIED",
  "PUBLISH_IN_PROGRESS",
  "STORAGE_UNAVAILABLE",
]);

export const createPublishScheduler = ({
  store,
  socialTools,
  config,
  kickPublish = async () => {},
  notify = async () => {},
  // After the Reel/picture is published: queue the Story, snapshot the
  // campaign history, start cleanup tracking (src/social/index.js).
  afterPublished = async () => {},
  // Publishing starts (the Instagram step is next): YouTube is queued here
  // so it runs whatever happens on Instagram.
  onPublishStart = async () => {},
  clock = () => new Date(),
  audit = async () => {},
  log = console,
  // Blog Automation settings (silent Reels); the same source the CRM view
  // uses, so a Reel the CRM shows as publishable is publishable here too.
  getSettings = async () => ({}),
}) => {
  const event = (status, by, note) => ({
    status,
    at: clock(),
    by: by ? String(by) : undefined,
    ...(note ? { note: String(note).slice(0, 300) } : {}),
  });
  const pushHistory = (...events) => ({
    history: { $each: events, $slice: -MAX_HISTORY },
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
        "The post changed since you read it; reload and retry",
        { currentRevision: revisionOf(post) },
      );
  };

  const blockersOf = async (post) => {
    const settings = await getSettings().catch(() => ({}));
    return publishBlockers(socialTools.view(post), {
      instagramConfigured: Boolean(config.instagram?.configured),
      allowSilentPublish: settings?.social?.reels?.allowSilentPublish !== false,
    });
  };

  return {
    blockersOf,

    // at: ISO time, or null/"now" for Publish now. Calling it again on a
    // scheduled post reschedules it.
    async schedule({ postId, expectedRevision, at }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      if (post.status === "published")
        throw new BlogToolError(
          "ALREADY_PUBLISHED",
          "This post is already published",
        );
      if (
        post.publishSchedule?.state === "publishing" ||
        post.status === "publishing"
      )
        throw Object.assign(
          new BlogToolError(
            "PUBLISH_IN_PROGRESS",
            "This post is being published right now",
          ),
          { retryable: true },
        );
      const blockers = await blockersOf(post);
      if (blockers.length)
        throw new BlogToolError(blockers[0].code, blockers[0].message, {
          blockers,
        });
      const now = clock();
      const mode = !at || at === "now" ? "now" : "later";
      let when = now;
      if (mode === "later") {
        when = new Date(at);
        if (Number.isNaN(when.getTime()))
          throw new BlogToolError(
            "VALIDATION_FAILED",
            "at must be an ISO date-time",
            { field: "at" },
          );
        if (when.getTime() < now.getTime() + MIN_LEAD_MS)
          throw new BlogToolError(
            "VALIDATION_FAILED",
            "Pick a time at least a minute from now, or use Publish now",
            { field: "at" },
          );
        if (when.getTime() > now.getTime() + MAX_AHEAD_MS)
          throw new BlogToolError(
            "VALIDATION_FAILED",
            "Posts can be scheduled up to 60 days ahead",
            { field: "at" },
          );
      }
      const rescheduled = post.publishSchedule?.state === "scheduled";
      const updated = await store.updateSocialPost(
        postId,
        { status: "approved", updatedAt: post.updatedAt ?? null },
        {
          $set: {
            publishSchedule: {
              state: "scheduled",
              mode,
              at: when,
              by: ctx.auth.adminUserId,
              setAt: now,
              attempts: 0,
              nextAttemptAt: when,
              lockedUntil: null,
              finishedAt: null,
              lastError: null,
              note: null,
            },
          },
          $push: pushHistory(
            event(
              "approved",
              ctx.auth.adminUserId,
              mode === "now"
                ? "publish now requested"
                : `${rescheduled ? "rescheduled" : "scheduled"} for ${when.toISOString()}`,
            ),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await audit({
        action:
          mode === "now" ? "crm.social.publish_now" : "crm.social.schedule",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_post",
        resourceId: postId,
        metadata: { at: when.toISOString(), rescheduled },
      });
      if (mode === "now") await kickPublish().catch(() => {});
      return { post: updated };
    },

    async cancel({ postId, expectedRevision }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      const state = post.publishSchedule?.state;
      if (state === "publishing")
        throw Object.assign(
          new BlogToolError(
            "PUBLISH_IN_PROGRESS",
            "It's being published right now; it can't be cancelled",
          ),
          { retryable: true },
        );
      if (state !== "scheduled")
        throw new BlogToolError("NOT_SCHEDULED", "This post isn't scheduled", {
          state: state || null,
        });
      const updated = await store.updateSocialPost(
        postId,
        {
          "publishSchedule.state": "scheduled",
          updatedAt: post.updatedAt ?? null,
        },
        {
          $set: {
            "publishSchedule.state": "cancelled",
            "publishSchedule.finishedAt": clock(),
            "publishSchedule.note": "Cancelled in the CRM",
            // A cancelled automatic publish leaves the post to people.
            ...(post.publishSchedule?.auto
              ? {
                  "publishMode.mode": "manual",
                  "publishMode.note": "automatic publish cancelled in the CRM",
                }
              : {}),
          },
          $push: pushHistory(
            event(post.status, ctx.auth.adminUserId, "schedule cancelled"),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await audit({
        action: "crm.social.schedule_cancel",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_post",
        resourceId: postId,
      });
      return { post: updated };
    },

    // The scheduled job: publish due posts one by one (also picks up a
    // publish left half-way by a restart, once its lease has expired).
    async publishDue({ max = 3 } = {}) {
      const summary = { published: 0, retrying: 0, failed: 0 };
      for (let index = 0; index < max; index += 1) {
        const now = clock();
        const post = await store.claimDuePublish(
          now,
          new Date(now.getTime() + PUBLISH_LEASE_MS),
        );
        if (!post) break;
        const postId = String(post._id);
        const schedule = post.publishSchedule;
        const ctx = {
          auth: {
            clientId: "crm",
            clientName: "AQUACRM scheduler",
            adminUserId: schedule.by ? String(schedule.by) : undefined,
            scopes: [],
          },
          correlationId: `schedule-${postId}-${schedule.attempts}`,
        };
        // Automatic publishing (no person approved it): the master switch
        // and every check are looked at again right before publishing. Off,
        // or a check failing: the post goes back to review, never out.
        if (schedule.auto) {
          const settings = await getSettings().catch(() => ({}));
          const off = settings?.social?.autoPublish?.enabled !== true;
          const blockers = off
            ? []
            : (await blockersOf(post)).filter(
                (blocker) => blocker.code !== "SOCIAL_POST_NOT_APPROVED",
              );
          if (off || blockers.length) {
            const reason = off
              ? "automatic publishing is switched off; approve it in the CRM"
              : `not published automatically: ${blockers[0].message}`;
            const error = {
              code: off ? "AUTO_PUBLISH_DISABLED" : blockers[0].code,
              message: reason,
              at: clock(),
              retryable: false,
            };
            await store
              .updateSocialPost(
                postId,
                { "publishSchedule.state": "publishing" },
                {
                  $set: {
                    status: "draft",
                    review: null,
                    "publishSchedule.state": "cancelled",
                    "publishSchedule.finishedAt": clock(),
                    "publishSchedule.lockedUntil": null,
                    "publishSchedule.lastError": error,
                    "publishSchedule.note": reason,
                    "publishMode.mode": "manual",
                    "publishMode.note": reason,
                  },
                  $push: pushHistory(event("draft", null, reason)),
                },
              )
              .catch(() => {});
            log.log?.(
              JSON.stringify({
                event: "social.autopublish.held",
                postId,
                code: error.code,
              }),
            );
            summary.held = (summary.held || 0) + 1;
            await notify({ type: "failed", post, error }).catch(() => {});
            continue;
          }
        }
        if (!(post.format === "reel" && !reelVideoReady(post)))
          await onPublishStart(postId).catch((error) =>
            log.error?.("onPublishStart failed:", error?.message),
          );
        // Threads / YouTube only: no Instagram publish. The post counts as
        // published (its destinations run on their own states).
        if (!instagramWanted(post) && post.format === "reel") {
          const done = await store
            .updateSocialPost(
              postId,
              { status: "approved", "publishSchedule.state": "publishing" },
              {
                $set: {
                  status: "published",
                  publishedAt: clock(),
                  "publishing.instagram.status": "skipped",
                  "publishSchedule.state": "published",
                  "publishSchedule.finishedAt": clock(),
                  "publishSchedule.lockedUntil": null,
                  "publishSchedule.lastError": null,
                },
                $push: pushHistory(
                  event(
                    "published",
                    null,
                    "published to Threads / YouTube only (no Instagram)",
                  ),
                ),
              },
            )
            .catch(() => null);
          if (done) {
            summary.published += 1;
            await afterPublished(postId, null).catch((error) =>
              log.error?.("afterPublished failed:", error?.message),
            );
            continue;
          }
        }
        try {
          if (post.format === "reel" && !reelVideoReady(post))
            throw new BlogToolError("REEL_NOT_READY", "The video isn't ready");
          const result = await socialTools.publishSocialPost({ postId }, ctx);
          await store.updateSocialPost(
            postId,
            { "publishSchedule.state": "publishing" },
            {
              $set: {
                "publishSchedule.state": "published",
                "publishSchedule.finishedAt": clock(),
                "publishSchedule.lockedUntil": null,
                "publishSchedule.lastError": null,
              },
            },
          );
          summary.published += 1;
          await afterPublished(postId, result).catch((error) =>
            log.error?.("afterPublished failed:", error?.message),
          );
          await notify({
            type: "published",
            post,
            permalink: result?.post?.publishing?.instagram?.permalink || null,
          }).catch(() => {});
        } catch (caught) {
          const code = caught?.code || "INTERNAL_ERROR";
          const current = await store.findSocialPost(postId);
          if (current?.status === "published") {
            await store.updateSocialPost(
              postId,
              { "publishSchedule.state": "publishing" },
              {
                $set: {
                  "publishSchedule.state": "published",
                  "publishSchedule.finishedAt": clock(),
                  "publishSchedule.lockedUntil": null,
                },
              },
            );
            summary.published += 1;
            await afterPublished(postId, null).catch((error) =>
              log.error?.("afterPublished failed:", error?.message),
            );
            continue;
          }
          const retry =
            (RETRYABLE.has(code) || caught?.retryable === true) &&
            schedule.attempts < MAX_PUBLISH_ATTEMPTS &&
            current?.status !== "draft" &&
            current?.status !== "rejected";
          const delayMs = Math.min(2 ** schedule.attempts * 60000, 30 * 60000);
          const error = errorRecord(
            caught?.code ? caught : { code, message: "Publishing failed" },
            { at: clock() },
          );
          error.retryable = retry;
          await store
            .updateSocialPost(
              postId,
              { "publishSchedule.state": "publishing" },
              {
                $set: retry
                  ? {
                      "publishSchedule.state": "scheduled",
                      "publishSchedule.nextAttemptAt": new Date(
                        clock().getTime() + delayMs,
                      ),
                      "publishSchedule.lockedUntil": null,
                      "publishSchedule.lastError": error,
                    }
                  : {
                      "publishSchedule.state": "failed",
                      "publishSchedule.finishedAt": clock(),
                      "publishSchedule.lockedUntil": null,
                      "publishSchedule.lastError": error,
                    },
              },
            )
            .catch(() => {});
          log.error?.(
            JSON.stringify({
              event: "social.schedule.publish",
              postId,
              ok: false,
              code,
              retry,
            }),
          );
          if (retry) summary.retrying += 1;
          else {
            summary.failed += 1;
            await notify({ type: "failed", post, error }).catch(() => {});
          }
        }
      }
      return summary;
    },
  };
};
