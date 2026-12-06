import { StageError, brandStage, imageStage, toStageError } from "./stages.js";
import { SYSTEM_PROMPT, bannerSchema, buildBannerPrompt } from "./prompts.js";

// Banner for an EXISTING image-less draft (channel "blog_banner", job kind
// "banner"). Same queue, retries and image/banner steps as a slot, but it
// never writes, creates, deletes or publishes a blog: it only attaches a
// branded banner to a draft that has no title image yet.
//
//   plan     - load the blog; stop if it is gone, live, or already has an image
//   write    - Claude writes the banner text and illustration scene
//   image    - the illustration (same step as slots: SVG by Claude by default)
//   brand    - the banner with the real logo (same step as slots)
//   validate - the banner is there and the blog still needs it
//   draft    - upload and attach it to the draft, then read it back

const EXCERPT_CHARS = 1500;

const plain = (html) =>
  String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Stops for good (no retry) when the blog no longer needs a banner.
const needsBanner = (blog, blogId) => {
  if (!blog)
    throw new StageError("BLOG_NOT_FOUND", `Blog ${blogId} no longer exists`, {
      retryable: false,
    });
  if (blog.status !== "draft")
    throw new StageError(
      "NOT_A_DRAFT",
      `"${blog.title}" is ${blog.status || "published"}; banners are only added to drafts`,
      { retryable: false },
    );
  if (blog.titleImages?.length)
    throw new StageError(
      "ALREADY_HAS_IMAGE",
      `"${blog.title}" already has a title image`,
      { retryable: false },
    );
  return blog;
};

export const bannerPlanStage = async ({ job, deps }) => {
  const blogId = String(job.blog || "");
  const blog = needsBanner(await deps.repo.loadBlogForBanner(blogId), blogId);
  return {
    output: {
      blogId,
      title: blog.title,
      slug: blog.slug || null,
      shortDescription: blog.shortDescription || null,
      excerpt: plain(blog.description).slice(0, EXCERPT_CHARS),
    },
  };
};

export const bannerWriteStage = async ({ outputs, signal, deps }) => {
  const { plan } = outputs;
  const { data, model, usage } = await deps.claudeJson({
    system: SYSTEM_PROMPT,
    prompt: buildBannerPrompt(plan),
    schema: bannerSchema,
    maxTokens: 4000,
    effort: "low",
    timeoutMs: 90 * 1000,
    signal,
  });
  return {
    output: {
      // Shaped like the article step's output so image/brand can be reused.
      blog: {
        title: plan.title,
        slug: plan.slug,
        titleImageAlt: data.imageAlt,
      },
      banner: data.banner,
      model,
      usage,
    },
  };
};

export const bannerValidateStage = async ({ job, outputs, deps }) => {
  const brand = outputs.brand || {};
  const blogId = String(job.blog || "");
  needsBanner(await deps.repo.loadBlogForBanner(blogId), blogId);
  const checks = [
    { id: "banner_url", ok: Boolean(brand.url), detail: "Banner stored" },
    {
      id: "banner_size",
      ok: brand.width === 1920 && brand.height === 1080,
      detail: "Banner is 1920×1080",
    },
    {
      id: "banner_logo_zone",
      ok: Boolean(brand.layout?.logoZone),
      detail: "Logo placed in its reserved zone",
    },
  ];
  const failed = checks.filter((c) => !c.ok);
  if (failed.length)
    throw new StageError(
      "VALIDATION_FAILED",
      `Banner not ready: ${failed.map((c) => c.detail).join("; ")}`,
      { retryable: false },
    );
  return { output: { ok: true, checks, warnings: [] } };
};

// Attaches the banner to the existing draft. The blog tools refuse to
// change a live blog's image without blogs:publish, which the pipeline
// never has. Nothing is deleted on failure: the blog is not ours.
export const bannerDraftStage = async ({ job, outputs, deps }) => {
  const { drafts } = deps;
  const blogId = String(job.blog || "");
  const { blog } = outputs.write;
  const brand = outputs.brand;
  const key = (step) => `content:${job.key}:${step}:a${job.attempts || 0}`;

  needsBanner(await deps.repo.loadBlogForBanner(blogId), blogId);

  let media;
  try {
    const banner = await deps.download(brand.url);
    ({ media } = await drafts.uploadBanner({
      buffer: banner,
      idempotencyKey: `content:${job.key}:banner:${brand.sha256.slice(0, 24)}`,
    }));
  } catch (error) {
    throw toStageError(error, "Storing the banner failed");
  }

  let saved;
  try {
    await drafts.attachBanner({
      blogId,
      mediaId: media.mediaId,
      applyBrandLogo: false,
      altText: blog.titleImageAlt,
      idempotencyKey: key("attach"),
    });
    ({ blog: saved } = await drafts.getDraft(blogId));
  } catch (error) {
    throw toStageError(error, "Attaching the banner failed");
  }
  const problems = [];
  if (saved.status !== "draft") problems.push(`status is ${saved.status}`);
  if (
    saved.titleImages?.length !== 1 ||
    saved.titleImages[0].id !== media.publicId
  )
    problems.push("banner not attached");
  if (problems.length)
    throw new StageError(
      "READBACK_FAILED",
      `Banner check failed: ${problems.join(", ")}`,
    );

  return {
    output: {
      blogId,
      slug: saved.slug,
      status: saved.status,
      adminUrl: saved.adminUrl || null,
      mediaId: media.mediaId,
      imageUrl: saved.titleImages[0].secure_url,
    },
  };
};

export const blogBannerChannel = Object.freeze({
  name: "blog_banner",
  stages: Object.freeze({
    plan: bannerPlanStage,
    write: bannerWriteStage,
    image: imageStage,
    brand: brandStage,
    validate: bannerValidateStage,
    draft: bannerDraftStage,
  }),
});
