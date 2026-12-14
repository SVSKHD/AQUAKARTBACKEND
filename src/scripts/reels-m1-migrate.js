// Social Automation V3 M1: one-off production migration and recovery of
// existing stuck posts. Dry run by default (reads only and prints a report);
// --apply makes the changes. Run inside the backend container after the M1
// deploy, and only with the administrator's approval:
//
//   docker exec aquakartbackend_container npm run reels:m1-migrate
//   docker exec aquakartbackend_container npm run reels:m1-migrate -- --apply
//
// What --apply does (nothing here publishes, approves or generates images):
//   1. settings: social.reels.allowSilentPublish -> true (the new default).
//      The previous value is printed for the rollback.
//   2. Reels waiting for audio -> automatic audio: a fitting licensed track
//      if there is one, otherwise a silent video is queued (same artwork,
//      post stays a draft, approval still needed).
//   3. Renders left "rendering" by a crash after their last attempt ->
//      failed (RENDER_INTERRUPTED), then queued again.
//   4. Renders that failed only because silent Reels were off
//      (AUDIO_REQUIRED) -> queued again.
//   5. Direct publishes left "publishing" by a restart -> reconciled with
//      Instagram through their asset (never re-posted): published, back to
//      approved (nothing posted) or approved with outcome "uncertain".
// Reported only (no change needed): failed Instagram assets, approved posts
// whose last publish failed (e.g. "Pressure Pump for Shower": Try again in
// the CRM, after approval to publish), and the counts above.
import "../../config.js";
import mongoose from "mongoose";

const apply = process.argv.includes("--apply");
if (!process.env.DB_URL) throw new Error("DB_URL is required.");

const out = (label, value) =>
  console.log(`${label}: ${JSON.stringify(value, null, 2)}`);

await mongoose.connect(process.env.DB_URL);
try {
  const [{ contentSettings }, { socialServices }, { mongoStore }] =
    await Promise.all([
      import("../content/settings.js"),
      import("../social/index.js"),
      import("../services/mcp/store.js"),
    ]);
  const { default: SocialPost } = await import("../models/socialPost.js");
  const { default: InstagramAsset } =
    await import("../models/mcp/instagramAsset.js");
  const report = { mode: apply ? "apply" : "dry-run", at: new Date() };

  // 1. Settings
  const info = await contentSettings.getContentSettingsInfo();
  const reels = info.settings?.social?.reels || {};
  report.settings = {
    stored: info.stored,
    allowSilentPublish: reels.allowSilentPublish,
    silentTrack: reels.silentTrack,
    profile: reels.profile,
    shareToFeed: reels.shareToFeed,
    rollbackPatch: {
      social: {
        reels: { allowSilentPublish: reels.allowSilentPublish ?? false },
      },
    },
  };
  if (apply && reels.allowSilentPublish !== true) {
    await contentSettings.saveContentSettings({
      social: { reels: { allowSilentPublish: true } },
    });
    report.settings.changed = true;
  }

  const services = await socialServices();
  const now = new Date();

  // 2. Waiting for audio
  const waiting = await SocialPost.find({
    format: "reel",
    "reel.render.status": "waiting_audio",
  })
    .select("_id title status reel.autoAudio reel.audioMode")
    .lean();
  report.waitingForAudio = waiting.map((p) => ({
    postId: String(p._id),
    title: p.title,
    status: p.status,
  }));
  if (apply && waiting.length) {
    // Older Reels saved by a person without a track are switched to
    // automatic so the server may queue them (track or silent).
    await SocialPost.updateMany(
      {
        _id: { $in: waiting.map((p) => p._id) },
        "reel.render.status": "waiting_audio",
      },
      { $set: { "reel.autoAudio": true, "reel.audioMode": "automatic" } },
    );
    report.waitingResumed = (
      await services.reels.resumeWaitingForAudio({ max: 100 })
    ).resumed;
  }

  // 3. Abandoned renders
  const abandoned = await SocialPost.find({
    format: "reel",
    "reel.render.status": "rendering",
    "reel.render.lockedUntil": { $lt: now },
  })
    .select("_id title reel.render.attempts")
    .lean();
  report.abandonedRenders = abandoned.map((p) => ({
    postId: String(p._id),
    title: p.title,
    attempts: p.reel?.render?.attempts || 0,
  }));
  if (apply)
    report.interrupted = await services.reels.recoverAbandonedRenders();

  // 4. Failed renders worth queueing again
  const failedFilter = {
    format: "reel",
    status: { $in: ["draft", "rejected"] },
    "reel.render.status": "failed",
    "reel.render.error.code": { $in: ["AUDIO_REQUIRED", "RENDER_INTERRUPTED"] },
  };
  const failedRenders = await SocialPost.find(failedFilter)
    .select("_id title reel.render.error.code")
    .lean();
  report.failedRenders = failedRenders.map((p) => ({
    postId: String(p._id),
    title: p.title,
    code: p.reel?.render?.error?.code,
  }));
  if (apply && failedRenders.length) {
    const result = await SocialPost.updateMany(failedFilter, {
      $set: {
        "reel.render.status": "queued",
        "reel.render.attempts": 0,
        "reel.render.queuedAt": now,
        "reel.render.nextAttemptAt": null,
        "reel.render.error": null,
      },
    });
    report.failedRendersQueued = result.modifiedCount || 0;
  }

  // 5. Abandoned direct publishes
  const stale = await mongoStore.findStalePublishing(now, 50);
  report.stalePublishing = stale.map((p) => ({
    postId: String(p._id),
    title: p.title,
  }));
  if (apply) {
    report.staleRecovered = [];
    for (const post of stale) {
      const postId = String(post._id);
      const result = await services.socialTools.recoverStalePublish(postId);
      if (result.state === "published")
        await services.afterPublished(postId).catch(() => {});
      report.staleRecovered.push({ postId, ...result });
    }
  }

  // Reported only
  report.failedAssets = (
    await InstagramAsset.find({
      status: { $in: ["FAILED", "PUBLISH_UNCERTAIN"] },
    })
      .select("assetId status mediaType lastError updatedAt")
      .limit(50)
      .lean()
  ).map((a) => ({
    assetId: a.assetId,
    status: a.status,
    mediaType: a.mediaType || "IMAGE",
    lastError: a.lastError?.code || null,
  }));
  report.failedPublishes = (
    await SocialPost.find({
      status: "approved",
      "publishing.instagram.status": "failed",
    })
      .select("_id title format publishing.instagram")
      .limit(50)
      .lean()
  ).map((p) => ({
    postId: String(p._id),
    title: p.title,
    format: p.format || "image",
    lastError: p.publishing?.instagram?.lastError?.code || null,
    next: "Try again in the CRM (publishes to Instagram: needs approval)",
  }));

  out("Reels M1 migration", report);
  if (!apply) console.log("\nDry run: nothing changed. Add --apply to apply.");
} finally {
  await mongoose.disconnect();
}
process.exit(0);
