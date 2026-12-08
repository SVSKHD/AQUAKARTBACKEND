import ContentJob from "../models/content/contentJob.js";
import ContentOutput from "../models/content/contentOutput.js";

// Fills in post.origin for Blog Automation's Instagram squares created
// before the origin was stored on the post: which provider drew the
// illustration and which models were used, read from the content job
// outputs. Read-only; nothing is written back. Posts that already carry
// the details, or don't come from the automation, are returned unchanged.
//
//   social job "draft" output (data.postId)  -> that social job
//   social job "plan" output                 -> slot job key, provider, blog
//   social job "write" output                -> caption model
//   slot job "image" output                  -> illustration model

export const createSocialOriginResolver = ({
  Output = ContentOutput,
  Job = ContentJob,
  log = console,
} = {}) => {
  const resolve = async (views) => {
    const missing = views.filter(
      (post) =>
        post?.origin?.kind === "automation" && !post.origin.imageProvider,
    );
    if (!missing.length) return;
    const drafts = await Output.find(
      { stage: "draft", "data.postId": { $in: missing.map((p) => p.postId) } },
      { job: 1, data: 1 },
    ).lean();
    if (!drafts.length) return;
    const socialJobs = drafts.map((d) => d.job);
    const outputs = await Output.find(
      { job: { $in: socialJobs }, stage: { $in: ["plan", "write"] } },
      { job: 1, stage: 1, data: 1 },
    ).lean();
    const byJob = new Map();
    for (const row of outputs) {
      const entry = byJob.get(String(row.job)) || {};
      entry[row.stage] = row.data || {};
      byJob.set(String(row.job), entry);
    }

    const sourceKeys = [
      ...new Set(
        outputs
          .filter((row) => row.stage === "plan" && row.data?.sourceJob)
          .map((row) => row.data.sourceJob),
      ),
    ];
    const sourceJobs = sourceKeys.length
      ? await Job.find({ key: { $in: sourceKeys } }, { key: 1 }).lean()
      : [];
    const images = sourceJobs.length
      ? await Output.find(
          { job: { $in: sourceJobs.map((j) => j._id) }, stage: "image" },
          { job: 1, data: 1 },
        ).lean()
      : [];
    const keyOfJob = new Map(sourceJobs.map((j) => [String(j._id), j.key]));
    const imageModelByKey = new Map(
      images.map((row) => [keyOfJob.get(String(row.job)), row.data?.model]),
    );

    const jobOfPost = new Map(
      drafts.map((d) => [String(d.data?.postId), String(d.job)]),
    );
    for (const post of missing) {
      const found = byJob.get(jobOfPost.get(post.postId));
      if (!found?.plan) continue;
      const { plan, write = {} } = found;
      Object.assign(post.origin, {
        imageProvider: plan.illustrationProvider || null,
        imageModel:
          plan.illustrationModel || imageModelByKey.get(plan.sourceJob) || null,
        captionModel: write.model || null,
        contentJob: plan.sourceJob || null,
        blogId: plan.blogId ? String(plan.blogId) : null,
        festival: plan.festival?.name || null,
      });
    }
  };

  // Never fails the request: without the lookup the card just shows
  // "Blog Automation" without the image provider.
  return async (views) => {
    try {
      await resolve(views);
    } catch (error) {
      log.warn?.("Social post origin lookup failed:", error?.message || error);
    }
    return views;
  };
};
