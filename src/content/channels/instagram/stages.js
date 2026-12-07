import { createHash } from "node:crypto";
import { validateCaption } from "../../../services/mcp/instagramTools.js";
import { renderSquareBanner, SQUARE } from "../../lib/banner.js";
import { StageError, toStageError } from "../blog/stages.js";
import {
  INSTAGRAM_SYSTEM_PROMPT,
  buildCaptionPrompt,
  captionSchema,
} from "./prompts.js";

// Instagram square post for a slot's blog (channel "instagram_square", job
// kind "social"). Queued by the dispatcher once the slot's blog draft is
// saved. It reuses that slot's illustration and banner text, so the post
// matches the blog banner, and ends as an UNPUBLISHED Instagram draft in
// CRM → Social Posts. Staff approve and publish it there; nothing here can
// post to Instagram (deps.social only creates and reads drafts).
//
//   plan     - load the source slot job: blog, banner text, illustration
//   write    - Claude writes the caption and alt text
//   image    - reuse the slot's illustration (no new image)
//   brand    - render the 1000x1000 square with the real logo file
//   validate - size, logo zone, caption within Instagram's rules
//   draft    - store the image and create the Instagram draft

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const permanent = (code, message) =>
  new StageError(code, message, { retryable: false });

const captionProblem = (caption) => {
  try {
    validateCaption(caption);
    return null;
  } catch (error) {
    const details = Array.isArray(error?.details)
      ? error.details.join("; ")
      : error?.message;
    return details || "Caption is not valid for Instagram";
  }
};

export const squarePlanStage = async ({ job, deps }) => {
  const source = await deps.sourceJobs.load(job.sourceJob);
  if (!source)
    throw permanent(
      "SOURCE_NOT_FOUND",
      `Job ${job.sourceJob} no longer exists`,
    );
  if (source.job.status !== "drafted")
    throw permanent(
      "SOURCE_NOT_DRAFTED",
      `${job.sourceJob} is at "${source.job.status}", not drafted`,
    );
  const { write, image } = source.outputs;
  if (!write?.banner || !write?.blog?.title || !image?.url)
    throw permanent(
      "SOURCE_INCOMPLETE",
      `${job.sourceJob} has no banner text or illustration to reuse`,
    );
  return {
    output: {
      sourceJob: job.sourceJob,
      blogId: source.outputs.draft?.blogId || null,
      title: write.blog.title,
      shortDescription: write.blog.shortDescription || null,
      keyword: write.primaryKeyword || null,
      banner: {
        eyebrow: write.banner.eyebrow,
        headline: write.banner.headline,
        subline: write.banner.subline,
      },
      illustrationUrl: image.url,
      illustrationProvider: image.provider || null,
      illustrationModel: image.model || null,
      scheduledFor: source.job.draftBy
        ? new Date(source.job.draftBy).toISOString()
        : null,
    },
  };
};

export const squareWriteStage = async ({ outputs, signal, deps }) => {
  const { plan } = outputs;
  const { data, model, usage } = await deps.claudeJson({
    system: INSTAGRAM_SYSTEM_PROMPT,
    prompt: buildCaptionPrompt(plan),
    schema: captionSchema,
    maxTokens: 4000,
    effort: "low",
    timeoutMs: 90 * 1000,
    signal,
  });
  // A caption Instagram would refuse is rewritten on the next attempt.
  const problem = captionProblem(data.caption);
  if (problem) throw new StageError("INVALID_CAPTION", problem);
  return {
    output: {
      // Shaped like the blog write output where later steps read it.
      blog: { title: plan.title },
      banner: plan.banner,
      caption: data.caption.trim(),
      altText: data.altText.trim(),
      model,
      usage,
    },
  };
};

// Same illustration as the blog banner: nothing new is generated.
export const squareImageStage = async ({ outputs }) => ({
  output: {
    provider: outputs.plan.illustrationProvider,
    url: outputs.plan.illustrationUrl,
    reused: true,
  },
});

export const squareBrandStage = async ({ outputs, settings, deps }) => {
  const fonts = await deps.checkFonts();
  if (!fonts.ok)
    throw permanent(
      "FONTS_MISSING",
      `Banner fonts missing: ${fonts.missing.join(", ")}`,
    );
  const { logo: logoSettings } = settings.images;
  const [illustration, logo] = await Promise.all([
    deps.download(outputs.image.url),
    deps.loadLogo(logoSettings.originalUrl),
  ]);
  const text = outputs.write.banner;
  const square = await renderSquareBanner({
    illustration,
    logo,
    eyebrow: text.eyebrow,
    headline: text.headline,
    subline: text.subline,
    widthPercent: logoSettings.widthPercent,
    clearSpaceRatio: logoSettings.clearSpaceRatio,
  });
  const hash = sha256(square.buffer);
  const uploaded = await deps.uploader.uploadImage(square.buffer, {
    publicId: `aquakart/content/square/${hash.slice(0, 32)}`,
  });
  return {
    output: {
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
      sha256: hash,
      width: square.width,
      height: square.height,
      bytes: square.bytes,
      quality: square.quality,
      layout: square.layout,
    },
    asset: {
      kind: "branded",
      provider: outputs.image.provider,
      mimeType: "image/jpeg",
      width: square.width,
      height: square.height,
      bytes: square.bytes,
      sha256: hash,
      publicId: uploaded.public_id,
      url: uploaded.secure_url,
    },
  };
};

export const squareCheckStage = async ({ outputs }) => {
  const brand = outputs.brand || {};
  const problem = captionProblem(outputs.write.caption);
  const checks = [
    { id: "square_url", ok: Boolean(brand.url), detail: "Square image stored" },
    {
      id: "square_size",
      ok: brand.width === SQUARE.width && brand.height === SQUARE.height,
      detail: `Image is ${SQUARE.width}×${SQUARE.height}`,
    },
    {
      id: "square_logo_zone",
      ok: Boolean(brand.layout?.logoZone),
      detail: "Logo placed in its reserved zone",
    },
    {
      id: "caption",
      ok: !problem,
      detail: problem || "Caption within Instagram's rules",
    },
  ];
  const failed = checks.filter((c) => !c.ok);
  if (failed.length)
    throw permanent(
      "VALIDATION_FAILED",
      `Instagram post not ready: ${failed.map((c) => c.detail).join("; ")}`,
    );
  return { output: { ok: true, checks, warnings: [] } };
};

// Stores the square through the blog media pipeline, then creates the
// Instagram draft. The social client can only create and read drafts.
export const squareDraftStage = async ({ job, outputs, deps }) => {
  const { plan, write, brand } = outputs;
  let media;
  try {
    const image = await deps.download(brand.url);
    ({ media } = await deps.drafts.uploadBanner({
      buffer: image,
      idempotencyKey: `content:${job.key}:square:${brand.sha256.slice(0, 24)}`,
    }));
  } catch (error) {
    throw toStageError(error, "Storing the Instagram image failed");
  }

  let post;
  try {
    ({ post } = await deps.social.createDraft({
      mediaId: media.mediaId,
      title: plan.title.slice(0, 150),
      platforms: ["instagram"],
      caption: write.caption,
      altText: write.altText,
      notes: `Automated Instagram post for ${plan.sourceJob}${plan.blogId ? ` (blog ${plan.blogId})` : ""}. Review the caption, then approve and publish.`,
      scheduledFor: plan.scheduledFor || undefined,
      origin: {
        imageProvider: plan.illustrationProvider || undefined,
        imageModel: plan.illustrationModel || undefined,
        captionModel: write.model || undefined,
        contentJob: plan.sourceJob,
        blogId: plan.blogId ? String(plan.blogId) : undefined,
      },
      idempotencyKey: `content:${job.key}:social:${brand.sha256.slice(0, 24)}`,
    }));
  } catch (error) {
    throw toStageError(error, "Creating the Instagram draft failed");
  }
  // An existing draft (same image + caption) is fine; anything else is not.
  if (!post?.postId || !["draft", "approved"].includes(post.status))
    throw new StageError(
      "READBACK_FAILED",
      `Instagram draft is "${post?.status || "missing"}"`,
    );

  return {
    output: {
      postId: post.postId,
      status: post.status,
      imageUrl: post.image?.imageUrl || null,
      mediaId: media.mediaId,
      blogId: plan.blogId,
    },
  };
};

export const instagramSquareChannel = Object.freeze({
  name: "instagram_square",
  stages: Object.freeze({
    plan: squarePlanStage,
    write: squareWriteStage,
    image: squareImageStage,
    brand: squareBrandStage,
    validate: squareCheckStage,
    draft: squareDraftStage,
  }),
});
