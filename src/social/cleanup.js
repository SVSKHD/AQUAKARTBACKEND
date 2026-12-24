import cloudinary from "cloudinary";
import SocialPostModel from "../models/socialPost.js";

// Cloudinary as temporary storage for social media publishing.
//
// 1. After a post is published and every enabled destination is verified
//    (Reel + Story, or a picture post, plus Threads when it was sent there),
//    its temporary media is deleted:
//      - the rendered MP4 (aquakart/social-reels/reel_<postId>_*)
//      - the branded artwork made by Blog Automation for this post
//        (aquakart/content/square/<sha>, aquakart/content/reel-art/<sha>)
//        and its copy in the blog media folder (Blogs/mcp_<sha>), only when
//        no blog and no other social post uses it
//    History stays on the post (caption, hashtags, audio, media ids,
//    permalink, times); nothing in it needs the deleted URLs.
// 2. The weekly reconciliation ("social-media-cleanup" job) retries failed
//    cleanups and deletes orphaned files in the dedicated social folders
//    after a grace period, protecting anything a pending, scheduled,
//    failed or uncertain post still references.
//
// Never touched: the Audio Library (aquakart/social-audio/), blog banners
// used by a blog, product/category images, logos, anything outside the
// folders below. dryRun reports what would be deleted without deleting.

export const SOCIAL_FOLDERS = Object.freeze([
  { prefix: "aquakart/social-reels/", resourceType: "video" },
  { prefix: "aquakart/content/square/", resourceType: "image" },
  { prefix: "aquakart/content/reel-art/", resourceType: "image" },
  { prefix: "aquakart/content/feed/", resourceType: "image" },
]);
const PROTECTED_PREFIXES = ["aquakart/social-audio/"];
const MAX_CLEANUP_ATTEMPTS = 5;
const CLEANUP_LEASE_MS = 10 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const REEL_VIDEO = /^aquakart\/social-reels\/reel_([a-f0-9]{24})_[a-f0-9]{16}$/;
const BLOG_MEDIA = /^Blogs\/mcp_([a-f0-9]{32})$/;

const inSocialFolder = (publicId) =>
  SOCIAL_FOLDERS.some((f) => publicId.startsWith(f.prefix)) &&
  !PROTECTED_PREFIXES.some((p) => publicId.startsWith(p));

// Is the post finished on every destination it was going to?
export const destinationsDone = (post) => {
  if (post?.status !== "published") return false;
  // Threads uses the same picture / Reel video: keep the media until the
  // Threads post is published or skipped. Posts from before Threads have no
  // state (never sent there).
  const threads = post.threads?.state;
  if (threads && !["published", "skipped"].includes(threads)) return false;
  // YouTube uploads the same Reel video: keep it until YouTube is done.
  const youtube = post.youtube?.state;
  if (youtube && !["published", "skipped"].includes(youtube)) return false;
  const story = post.story?.state;
  // Picture posts without a Story are done once published; Reels and any
  // post with a Story wait for the Story to be verified (or skipped).
  if (!story) return post.format !== "reel";
  return ["verified", "skipped"].includes(story);
};

export const cloudinaryMedia = {
  async destroy(publicId, resourceType) {
    const result = await cloudinary.v2.uploader.destroy(publicId, {
      resource_type: resourceType,
      invalidate: true,
    });
    // "not found" is fine: already gone (idempotent).
    if (result?.result !== "ok" && result?.result !== "not found")
      throw new Error(`Cloudinary answered ${result?.result || "nothing"}`);
    return result.result;
  },
  async list(prefix, resourceType, cursor) {
    const page = await cloudinary.v2.api.resources({
      type: "upload",
      prefix,
      resource_type: resourceType,
      max_results: 500,
      ...(cursor ? { next_cursor: cursor } : {}),
    });
    return {
      items: (page.resources || []).map((r) => ({
        publicId: r.public_id,
        bytes: r.bytes || 0,
        createdAt: r.created_at ? new Date(r.created_at) : null,
      })),
      next: page.next_cursor || null,
    };
  },
};

export const createSocialCleanup = ({
  Post = SocialPostModel,
  store,
  media = cloudinaryMedia,
  getSettings = async () => ({}),
  clock = () => new Date(),
  log = console,
}) => {
  const cleanupSettings = async () => {
    const settings = await getSettings().catch(() => ({}));
    return {
      enabled: settings?.social?.cleanup?.enabled !== false,
      dryRun: settings?.social?.cleanup?.dryRun !== false,
      graceDays: settings?.social?.cleanup?.graceDays || 7,
    };
  };

  // The temporary files of one published post, each with a reason to keep
  // it when it's still used elsewhere.
  const assetsOf = async (post) => {
    const postId = String(post._id);
    const assets = [];
    // The video in use, plus the other stored versions of an imported Reel
    // (original / plain / branded; the same file is listed once).
    const seen = new Set();
    for (const video of [
      post.reel?.render?.video,
      ...Object.values(post.reel?.external?.variants || {}),
    ]) {
      if (
        !video?.publicId ||
        seen.has(video.publicId) ||
        REEL_VIDEO.exec(video.publicId)?.[1] !== postId
      )
        continue;
      seen.add(video.publicId);
      assets.push({
        publicId: video.publicId,
        resourceType: "video",
        bytes: video.bytes || 0,
      });
    }
    // Only artwork the automation made for this post; a poster a person
    // uploaded or picked from Drive is theirs and stays. A picture post made
    // from Reel artwork also has the 9:16 original (post.reelArtwork).
    for (const image of [post.media, post.reelArtwork]) {
      const sha = image?.sha256;
      if (sha && post.origin?.contentJob) {
        const others = await Post.countDocuments({
          _id: { $ne: post._id },
          $or: [{ "media.sha256": sha }, { "reelArtwork.sha256": sha }],
        });
        if (others === 0) {
          for (const folder of [
            "aquakart/content/square/",
            "aquakart/content/reel-art/",
            "aquakart/content/feed/",
          ])
            assets.push({
              publicId: `${folder}${sha.slice(0, 32)}`,
              resourceType: "image",
              bytes: 0,
            });
          const blogCopy = String(image.publicId || "");
          if (BLOG_MEDIA.test(blogCopy)) {
            const usedByBlog = await store.blogsUsingImage(blogCopy, null);
            const usedByPost = await store.socialPostsUsingMedia(
              blogCopy,
              postId,
            );
            if (!usedByBlog && !usedByPost)
              assets.push({
                publicId: blogCopy,
                resourceType: "image",
                bytes: image.bytes || 0,
              });
          }
        }
      }
    }
    return assets;
  };

  // Called when a destination finishes: a post whose destinations are all
  // verified becomes eligible (idempotent).
  const markEligible = async (postId) => {
    const post = await store.findSocialPost(postId);
    if (!post || !destinationsDone(post)) return { eligible: false };
    if (post.cleanup?.state && post.cleanup.state !== "not_eligible")
      return { eligible: true, already: true };
    await store.updateSocialPost(
      postId,
      { status: "published" },
      {
        $set: {
          cleanup: { state: "pending", attempts: 0, nextAttemptAt: clock() },
        },
      },
    );
    return { eligible: true };
  };

  const cleanOne = async (post, { dryRun }) => {
    const assets = await assetsOf(post);
    const deleted = [];
    const failed = [];
    for (const asset of assets) {
      if (!inSocialFolder(asset.publicId) && !BLOG_MEDIA.test(asset.publicId))
        continue;
      if (dryRun) {
        deleted.push({ ...asset, at: clock(), dryRun: true });
        continue;
      }
      try {
        const result = await media.destroy(asset.publicId, asset.resourceType);
        deleted.push({
          publicId: asset.publicId,
          resourceType: asset.resourceType,
          bytes: result === "ok" ? asset.bytes : 0,
          at: clock(),
        });
      } catch (error) {
        failed.push({
          publicId: asset.publicId,
          reason: String(error?.message || error).slice(0, 200),
        });
      }
    }
    return { deleted, failed };
  };

  return {
    markEligible,
    assetsOf,

    // Per-post cleanups that are due (runs every minute with the publish
    // job). In dry-run mode posts stay "pending" and nothing is deleted.
    async runDue({ max = 5 } = {}) {
      const settings = await cleanupSettings();
      const summary = { cleaned: 0, failed: 0, dryRun: settings.dryRun };
      if (!settings.enabled || settings.dryRun) return summary;
      for (let index = 0; index < max; index += 1) {
        const now = clock();
        const post = await Post.findOneAndUpdate(
          {
            status: "published",
            $or: [
              {
                "cleanup.state": { $in: ["pending", "failed"] },
                "cleanup.nextAttemptAt": { $lte: now },
                "cleanup.attempts": { $lt: MAX_CLEANUP_ATTEMPTS },
              },
              {
                "cleanup.state": "running",
                "cleanup.lockedUntil": { $lt: now },
              },
            ],
          },
          {
            $set: {
              "cleanup.state": "running",
              "cleanup.lockedUntil": new Date(now.getTime() + CLEANUP_LEASE_MS),
            },
            $inc: { "cleanup.attempts": 1 },
          },
          { returnDocument: "after", sort: { "cleanup.nextAttemptAt": 1 } },
        ).lean();
        if (!post) break;
        if (!destinationsDone(post)) {
          await Post.updateOne(
            { _id: post._id },
            {
              $set: {
                "cleanup.state": "not_eligible",
                "cleanup.lockedUntil": null,
              },
            },
          );
          continue;
        }
        const { deleted, failed } = await cleanOne(post, { dryRun: false });
        const bytes = deleted.reduce((sum, d) => sum + (d.bytes || 0), 0);
        await Post.updateOne(
          { _id: post._id, "cleanup.state": "running" },
          {
            $set: {
              "cleanup.state": failed.length ? "failed" : "completed",
              "cleanup.lockedUntil": null,
              "cleanup.finishedAt": failed.length ? null : clock(),
              "cleanup.nextAttemptAt": failed.length
                ? new Date(clock().getTime() + 6 * 60 * 60 * 1000)
                : null,
              "cleanup.kept": failed,
              "cleanup.lastError": failed.length
                ? {
                    code: "CLEANUP_PARTIAL",
                    message: `${failed.length} file(s) could not be deleted`,
                    at: clock(),
                  }
                : null,
            },
            $inc: { "cleanup.bytesRecovered": bytes },
            $push: { "cleanup.deleted": { $each: deleted } },
          },
        );
        if (failed.length) summary.failed += 1;
        else summary.cleaned += 1;
      }
      return summary;
    },

    // Weekly reconciliation. Returns a detailed report (stored as the job
    // run's result in CRM → Jobs).
    async reconcile({ dryRun: forceDryRun } = {}) {
      const settings = await cleanupSettings();
      const dryRun = forceDryRun ?? settings.dryRun;
      const now = clock();
      const report = {
        dryRun,
        enabled: settings.enabled,
        graceDays: settings.graceDays,
        startedAt: now.toISOString(),
        retriedPosts: 0,
        scanned: 0,
        protected: 0,
        deleted: 0,
        bytesRecovered: 0,
        failedDeletions: [],
        wouldDelete: [],
        protectedSamples: [],
      };
      if (!settings.enabled)
        return { ...report, note: "Cleanup is switched off" };

      // 1. Failed per-post cleanups get a fresh set of attempts.
      if (!dryRun) {
        const retried = await Post.updateMany(
          { status: "published", "cleanup.state": "failed" },
          {
            $set: {
              "cleanup.state": "pending",
              "cleanup.attempts": 0,
              "cleanup.nextAttemptAt": now,
            },
          },
        );
        report.retriedPosts = retried?.modifiedCount || 0;
      }
      // Published posts whose destinations finished but never got marked.
      const unmarked = await Post.find({
        status: "published",
        $or: [
          { cleanup: { $exists: false } },
          { "cleanup.state": "not_eligible" },
        ],
      })
        .select("_id status format story threads youtube")
        .limit(200)
        .lean();
      report.eligibleNow = unmarked.filter(destinationsDone).length;
      if (!dryRun)
        for (const post of unmarked.filter(destinationsDone))
          await markEligible(String(post._id)).catch(() => {});

      // 2. Orphans in the dedicated folders.
      const cutoff = now.getTime() - settings.graceDays * DAY;
      for (const folder of SOCIAL_FOLDERS) {
        let cursor = null;
        let pages = 0;
        do {
          const page = await media.list(
            folder.prefix,
            folder.resourceType,
            cursor,
          );
          cursor = page.next;
          pages += 1;
          for (const item of page.items) {
            report.scanned += 1;
            const reason = await this.protectionOf(item, cutoff);
            if (reason) {
              report.protected += 1;
              if (report.protectedSamples.length < 20)
                report.protectedSamples.push({
                  publicId: item.publicId,
                  reason,
                });
              continue;
            }
            if (dryRun) {
              if (report.wouldDelete.length < 100)
                report.wouldDelete.push({
                  publicId: item.publicId,
                  bytes: item.bytes,
                });
              report.deleted += 1;
              report.bytesRecovered += item.bytes;
              continue;
            }
            try {
              await media.destroy(item.publicId, folder.resourceType);
              report.deleted += 1;
              report.bytesRecovered += item.bytes;
            } catch (error) {
              report.failedDeletions.push({
                publicId: item.publicId,
                reason: String(error?.message || error).slice(0, 200),
              });
            }
          }
        } while (cursor && pages < 20);
      }
      report.finishedAt = clock().toISOString();
      log.log?.(
        JSON.stringify({
          event: "social.cleanup.reconcile",
          dryRun,
          scanned: report.scanned,
          deleted: report.deleted,
          protected: report.protected,
          failed: report.failedDeletions.length,
        }),
      );
      return report;
    },

    // Why an orphan candidate must be kept, or null when it may go.
    async protectionOf(item, cutoff) {
      const { publicId } = item;
      if (!inSocialFolder(publicId)) return "outside the social folders";
      if (!item.createdAt || item.createdAt.getTime() > cutoff)
        return "newer than the grace period";
      const video = REEL_VIDEO.exec(publicId);
      if (video) {
        const owner = await Post.findById(video[1])
          .select(
            "status reel.render.video.publicId reel.external.variants cleanup story threads youtube",
          )
          .lean();
        if (!owner) return null; // post deleted: orphan
        const kept = [
          owner.reel?.render?.video?.publicId,
          ...Object.values(owner.reel?.external?.variants || {}).map(
            (variant) => variant?.publicId,
          ),
        ];
        if (!kept.includes(publicId)) return null; // old render
        if (owner.status !== "published") return "the post isn't published yet";
        if (!destinationsDone(owner))
          return "the Story or the Threads post isn't finished yet";
        return owner.cleanup?.state === "completed"
          ? null
          : "the post's own cleanup will remove it";
      }
      const hash = publicId.split("/").pop();
      if (!/^[a-f0-9]{32}$/.test(hash)) return "unrecognised name";
      const users = await Post.find({
        $or: [
          { "media.sha256": { $regex: `^${hash}` } },
          { "reelArtwork.sha256": { $regex: `^${hash}` } },
        ],
      })
        .select("status format story threads youtube cleanup")
        .lean();
      if (!users.length) return null;
      const active = users.find((p) => !destinationsDone(p));
      if (active) return `used by a ${active.status} post`;
      return users.every((p) => p.cleanup?.state === "completed")
        ? null
        : "the post's own cleanup will remove it";
    },
  };
};
