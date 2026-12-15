import { createHash } from "node:crypto";
import { validateCaption } from "../../../services/mcp/instagramTools.js";
import {
  PHOTO_FRAMES,
  renderPhotoSquare,
  renderSquareBanner,
  SQUARE,
} from "../../lib/banner.js";
import {
  buildStudioPhotoPrompt,
  generatePhoto,
  similarScene,
} from "../../lib/photo.js";
import { MAX_ATTEMPTS } from "../../statuses.js";
import { StageError, toStageError } from "../blog/stages.js";
import {
  FESTIVAL_SYSTEM_PROMPT,
  INSTAGRAM_SYSTEM_PROMPT,
  buildCaptionPrompt,
  buildFestivalPrompt,
  buildStudioPrompt,
  captionSchema,
  festivalSchema,
  photoCaptionSchema,
  studioSchema,
} from "./prompts.js";

// Instagram posts made by Blog Automation. Each ends as an UNPUBLISHED
// Instagram draft in CRM → Social Posts; staff approve and publish it there.
// Nothing here can post to Instagram (deps.social only creates and reads
// drafts).
//
// instagram_square (job kind "social"): queued once a slot's blog draft is
// saved, made from that blog.
//   plan     - load the source slot job: blog, banner text, illustration
//   write    - Claude writes the caption and alt text (and, for a photo,
//              the scene, different from recent ones)
//   image    - Gemini photo (settings.instagram.imageSource "gemini_photo";
//              different from recent pictures) or the slot's illustration;
//              a failed photo falls back to the illustration
//   brand    - 1000x1000: full-bleed photo with the WHITE logo, or the
//              illustration layout with the original logo
//   validate - size, logo zone, caption within Instagram's rules
//   draft    - store the image and create the Instagram draft
//
// instagram_festival (job kind "social"): one per festival and date from
// settings.festivals, made leadDays before. Same steps; Claude writes the
// greeting and the scene, Gemini makes the photo (no illustration to fall
// back to, so a failure retries and then alerts).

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

// Social media V2: automated drafts become 10 s still-image Reels. The
// photo is generated portrait (1024x1536) and branded at 1080x1920 with the
// logo and text inside Instagram's safe areas; the server then picks a
// licensed Audio Library track and renders the MP4 (src/social). Off →
// the older square picture drafts.
export const reelMode = (settings) =>
  settings?.social?.reels?.automatic === true;

const usesPhoto = (settings) =>
  ["photo", "gemini_photo"].includes(
    settings?.instagram?.imageSource || "photo",
  );

// Which provider makes Instagram photos for this kind of post, or null when
// none is available (OpenAI off or not set up, Gemini images off). No
// automatic switch from one provider to the other.
export const photoProviderFor = (settings, use) => {
  const gen = settings?.imageGeneration;
  if (!gen) return "gemini"; // settings from before image providers existed
  if (gen.provider === "openai")
    return gen.openai.enabled && gen.openai.useFor[use] ? "openai" : null;
  if (gen.provider === "gemini")
    return gen.geminiImagesEnabled ? "gemini" : null;
  return null;
};

const PROVIDER_LABEL = { openai: "OpenAI", gemini: "Gemini" };

// Recent Instagram pictures (hash + scene), newest first. A failed lookup
// only weakens the duplicate check; it never stops the post.
const loadRecent = async (deps, log) => {
  try {
    return (await deps.recentImages?.list({ now: deps.clock?.() })) || [];
  } catch (error) {
    log?.warn?.(
      "content-automation: recent images lookup failed:",
      error?.message,
    );
    return [];
  }
};
const recentScenesOf = (recent, limit = 20) =>
  recent
    .map((item) => item.scene)
    .filter(Boolean)
    .slice(0, limit);

const checkScene = (scene, recentScenes) => {
  const similar = similarScene(scene, recentScenes);
  // Retryable: the next attempt asks Claude again.
  if (similar)
    throw new StageError(
      "DUPLICATE_SCENE",
      `Scene too close to a recent post (${Math.round(similar.score * 100)}% alike): "${similar.scene.slice(0, 80)}"`,
    );
};

// Image studio pictures always come from OpenAI GPT Image (no Gemini, no
// automatic switch): OpenAI must be the provider and switched on.
export const studioProviderFor = (settings) => {
  const gen = settings?.imageGeneration;
  return gen?.provider === "openai" && gen.openai?.enabled ? "openai" : null;
};

const PURPOSE = {
  festivals: "instagram_festival",
  studio: "instagram_studio",
};

const photoOutput = async ({
  job,
  scene,
  use,
  settings,
  signal,
  deps,
  provider: chosen,
  recent: givenRecent,
  promptFor,
}) => {
  const provider =
    chosen === undefined ? photoProviderFor(settings, use) : chosen;
  if (!provider)
    throw permanent(
      "PENDING_CONFIGURATION",
      "Image generation is pending configuration: switch on OpenAI images (with a tested key) in Blog Automation → Settings",
    );
  const recent = givenRecent || (await loadRecent(deps));
  let generate;
  let model;
  if (provider === "openai") {
    if (!deps.imageService)
      throw permanent("NOT_CONFIGURED", "Image service missing");
    model = settings.imageGeneration.openai.model;
    // One paid request per job and variation; a retry of this stage gets
    // the stored picture back from the ledger instead of paying again.
    generate = ({ prompt, variation, signal: requestSignal }) =>
      deps.imageService.generate({
        key: `${job?.key || "job"}:image:v${variation}`,
        jobKey: job?.key || null,
        purpose: PURPOSE[use] || "instagram_square",
        prompt,
        size: reelMode(settings) ? "1024x1536" : "1024x1024",
        signal: requestSignal,
      });
  } else {
    generate = deps.images?.gemini;
    model = settings.instagram.photoModel;
    if (!generate)
      throw permanent("NOT_CONFIGURED", "Gemini image provider missing");
  }
  let photo;
  try {
    photo = await generatePhoto({
      generate,
      model,
      scene,
      recent,
      signal,
      maxTries: provider === "openai" ? 1 : undefined,
      label: PROVIDER_LABEL[provider],
      ...(promptFor ? { promptFor } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new StageError(
      error?.code || "PHOTO_FAILED",
      `${PROVIDER_LABEL[provider]} photo failed: ${String(error?.message || error).slice(0, 200)}`,
      // A paid request is tried again only when nothing was billed and
      // waiting can help (rate limit, request already in flight).
      {
        retryable:
          provider === "openai"
            ? error?.retryable === true
            : error?.retryable !== false,
      },
    );
  }
  // OpenAI pictures are already stored by the image service.
  const url =
    photo.url ||
    (
      await deps.uploader.uploadImage(photo.buffer, {
        publicId: `aquakart/content/photo/${sha256(photo.buffer).slice(0, 32)}`,
      })
    ).secure_url;
  return {
    kind: "photo",
    provider,
    model: photo.model || model,
    url,
    hash: photo.hash,
    scene,
    variation: photo.variation,
    reused: false,
    portrait: provider === "openai" && reelMode(settings),
    ...(provider === "openai"
      ? {
          generationKey: photo.key,
          costUsd: photo.costUsd,
          fromLedger: Boolean(photo.reused),
        }
      : {}),
  };
};

const brandOutput = async ({ outputs, settings, deps, text }) => {
  const fonts = await deps.checkFonts();
  if (!fonts.ok)
    throw permanent(
      "FONTS_MISSING",
      `Banner fonts missing: ${fonts.missing.join(", ")}`,
    );
  const { logo: logoSettings } = settings.images;
  const photo = outputs.image.kind === "photo";
  const [picture, logo] = await Promise.all([
    deps.download(outputs.image.url),
    // White logo on the dark photo scrim, original on the light layout.
    deps.loadLogo(photo ? logoSettings.whiteUrl : logoSettings.originalUrl),
  ]);
  const common = {
    logo,
    eyebrow: text.eyebrow,
    headline: text.headline,
    subline: text.subline,
    widthPercent: logoSettings.widthPercent,
    clearSpaceRatio: logoSettings.clearSpaceRatio,
  };
  // Portrait photos (Reel mode) are branded twice from the same photo, no
  // extra paid picture: a 4:5 feed picture (1080x1350, the post's picture, so
  // it can always be approved and published as a picture) and the 9:16 Reel
  // artwork (1080x1920) for the Reel and the Story. Illustrations keep the
  // square layout (the Reel renderer fits it whole on a blurred background).
  const vertical = photo && outputs.image.portrait === true;
  const square = photo
    ? await renderPhotoSquare({
        photo: picture,
        ...common,
        frame: vertical ? PHOTO_FRAMES.feed : PHOTO_FRAMES.square,
      })
    : await renderSquareBanner({ illustration: picture, ...common });
  const hash = sha256(square.buffer);
  const uploaded = await deps.uploader.uploadImage(square.buffer, {
    publicId: `aquakart/content/${vertical ? "feed" : "square"}/${hash.slice(0, 32)}`,
  });
  let reel = null;
  if (vertical) {
    const art = await renderPhotoSquare({
      photo: picture,
      ...common,
      frame: PHOTO_FRAMES.reel,
    });
    const artHash = sha256(art.buffer);
    const stored = await deps.uploader.uploadImage(art.buffer, {
      publicId: `aquakart/content/reel-art/${artHash.slice(0, 32)}`,
    });
    reel = {
      url: stored.secure_url,
      publicId: stored.public_id,
      sha256: artHash,
      width: art.width,
      height: art.height,
      bytes: art.bytes,
      layout: art.layout,
    };
  }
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
      reel,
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
    brand.layout?.frame === "reel"
      ? {
          id: "reel_size",
          ok:
            brand.width === PHOTO_FRAMES.reel.width &&
            brand.height === PHOTO_FRAMES.reel.height,
          detail: `Image is ${PHOTO_FRAMES.reel.width}×${PHOTO_FRAMES.reel.height} (9:16)`,
        }
      : brand.layout?.frame === "feed"
        ? {
            id: "feed_size",
            ok:
              brand.width === PHOTO_FRAMES.feed.width &&
              brand.height === PHOTO_FRAMES.feed.height,
            detail: `Image is ${PHOTO_FRAMES.feed.width}×${PHOTO_FRAMES.feed.height} (4:5, Instagram feed)`,
          }
        : {
            id: "square_size",
            ok: brand.width === SQUARE.width && brand.height === SQUARE.height,
            detail: `Image is ${SQUARE.width}×${SQUARE.height}`,
          },
    {
      id: "square_logo_zone",
      ok: Boolean(brand.layout?.logoZone),
      detail: "Logo placed in its reserved zone",
    },
    ...(brand.reel
      ? [
          {
            id: "reel_art",
            ok:
              brand.reel.width === PHOTO_FRAMES.reel.width &&
              brand.reel.height === PHOTO_FRAMES.reel.height &&
              Boolean(brand.reel.layout?.logoZone),
            detail: `Reel artwork is ${PHOTO_FRAMES.reel.width}×${PHOTO_FRAMES.reel.height} (9:16) with the logo in its zone`,
          },
        ]
      : []),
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
  const warnings = outputs.image?.fallback
    ? [`No photo, used the blog illustration: ${outputs.image.fallback}`]
    : [];
  return { output: { ok: true, checks, warnings } };
};

// Stores the square through the blog media pipeline, then creates the
// Instagram draft. The social client can only create and read drafts.
const createDraft = async ({
  job,
  outputs,
  deps,
  title,
  notes,
  origin,
  settings,
  campaign,
}) => {
  const { write, brand, image } = outputs;
  let media;
  try {
    const buffer = await deps.download(brand.url);
    ({ media } = await deps.drafts.uploadBanner({
      buffer,
      idempotencyKey: `content:${job.key}:square:${brand.sha256.slice(0, 24)}`,
    }));
  } catch (error) {
    throw toStageError(error, "Storing the Instagram image failed");
  }
  // The 9:16 Reel artwork made alongside the 4:5 feed picture: stored the
  // same way and attached to the post for the Reel and the Story.
  let reelMedia = null;
  if (brand.reel?.url) {
    try {
      const buffer = await deps.download(brand.reel.url);
      ({ media: reelMedia } = await deps.drafts.uploadBanner({
        buffer,
        idempotencyKey: `content:${job.key}:reel-art:${brand.reel.sha256.slice(0, 24)}`,
      }));
    } catch (error) {
      throw toStageError(error, "Storing the Reel artwork failed");
    }
  }

  // Reel artwork gets its own idempotency key: drafts tried before Reel
  // artwork was accepted stored a non-retryable INVALID_ASPECT_RATIO under
  // the old key, which a Retry would otherwise replay.
  const reelArtwork = brand.layout?.frame === "reel";
  let post;
  try {
    ({ post } = await deps.social.createDraft({
      mediaId: media.mediaId,
      title: title.slice(0, 150),
      platforms: ["instagram"],
      caption: write.caption,
      altText: write.altText,
      notes,
      scheduledFor: outputs.plan.scheduledFor || undefined,
      origin: {
        imageProvider: image?.provider || undefined,
        imageModel: image?.model || undefined,
        captionModel: write.model || undefined,
        ...origin,
      },
      idempotencyKey: `content:${job.key}:${reelArtwork ? "reel-social" : "social"}:${brand.sha256.slice(0, 24)}`,
      reelArtwork,
      reelArtworkMediaId: reelMedia?.mediaId || undefined,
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
  // Reel + Social SEO. Failures here never lose the draft: staff can make
  // the Reel and refresh the research in the CRM.
  const warnings = [];
  if (reelMode(settings) && deps.socialV2) {
    try {
      await deps.socialV2.prepareReel(
        post.postId,
        campaign || { topic: title },
      );
    } catch (error) {
      warnings.push(
        `Reel not prepared: ${String(error?.message || error).slice(0, 160)}`,
      );
    }
    try {
      await deps.socialV2.research(post.postId);
    } catch (error) {
      warnings.push(
        `SEO research failed: ${String(error?.message || error).slice(0, 160)}`,
      );
    }
  }
  return { post, media, warnings };
};

// --- instagram_square ------------------------------------------------------

export const squarePlanStage = async ({ job, settings, deps }) => {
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
  const photo = usesPhoto(settings);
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
      photo,
      recentScenes: photo ? recentScenesOf(await loadRecent(deps)) : [],
      scheduledFor: source.job.draftBy
        ? new Date(source.job.draftBy).toISOString()
        : null,
    },
  };
};

export const squareWriteStage = async ({ outputs, signal, deps }) => {
  const { plan } = outputs;
  const photo = Boolean(plan.photo);
  const { data, model, usage } = await deps.claudeJson({
    system: INSTAGRAM_SYSTEM_PROMPT,
    prompt: buildCaptionPrompt({ ...plan, photo }),
    schema: photo ? photoCaptionSchema : captionSchema,
    maxTokens: 4000,
    effort: "low",
    timeoutMs: 90 * 1000,
    signal,
  });
  // A caption Instagram would refuse is rewritten on the next attempt.
  const problem = captionProblem(data.caption);
  if (problem) throw new StageError("INVALID_CAPTION", problem);
  if (photo) checkScene(data.scene, plan.recentScenes || []);
  return {
    output: {
      // Shaped like the blog write output where later steps read it.
      blog: { title: plan.title },
      banner: plan.banner,
      caption: data.caption.trim(),
      altText: data.altText.trim(),
      ...(photo ? { scene: data.scene.trim() } : {}),
      model,
      usage,
    },
  };
};

const reuseIllustration = (plan, fallback = null) => ({
  kind: "illustration",
  provider: plan.illustrationProvider,
  model: plan.illustrationModel || null,
  url: plan.illustrationUrl,
  reused: true,
  ...(fallback ? { fallback } : {}),
});

// Gemini photo, or the slot's illustration (setting, or Gemini failing on
// the last attempt, so the post is never lost).
export const squareImageStage = async ({
  job,
  outputs,
  settings,
  signal,
  deps,
}) => {
  const { plan, write = {} } = outputs;
  if (!plan.photo || !write.scene) return { output: reuseIllustration(plan) };
  try {
    return {
      output: await photoOutput({
        job,
        scene: write.scene,
        use: "instagram",
        settings,
        signal,
        deps,
      }),
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    const lastAttempt =
      error?.retryable === false || (job?.attempts || 0) + 1 >= MAX_ATTEMPTS;
    if (!lastAttempt) throw error;
    return {
      output: reuseIllustration(
        plan,
        String(error?.message || error).slice(0, 200),
      ),
    };
  }
};

export const squareBrandStage = async ({ outputs, settings, deps }) =>
  brandOutput({ outputs, settings, deps, text: outputs.write.banner });

export const squareDraftStage = async ({ job, outputs, settings, deps }) => {
  const { plan } = outputs;
  const { post, media, warnings } = await createDraft({
    job,
    outputs,
    deps,
    settings,
    campaign: {
      topic: plan.keyword ? `${plan.title} (${plan.keyword})` : plan.title,
      slot:
        String(plan.sourceJob || "")
          .split(":")
          .pop() || null,
      blogTitle: plan.title,
    },
    title: plan.title,
    notes: `Automated Instagram post for ${plan.sourceJob}${plan.blogId ? ` (blog ${plan.blogId})` : ""}. Review the caption, then approve and publish.`,
    origin: {
      contentJob: plan.sourceJob,
      blogId: plan.blogId ? String(plan.blogId) : undefined,
    },
  });
  return {
    output: {
      postId: post.postId,
      status: post.status,
      imageUrl: post.image?.imageUrl || null,
      mediaId: media.mediaId,
      blogId: plan.blogId,
      ...(warnings.length ? { warnings } : {}),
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

// --- instagram_festival ----------------------------------------------------

export const festivalPlanStage = async ({ job, deps }) => {
  const festival = job.festival;
  if (!festival?.name || !festival?.date)
    throw permanent("FESTIVAL_MISSING", `${job.key} has no festival details`);
  const recent = await loadRecent(deps);
  return {
    output: {
      festival: {
        name: festival.name,
        date: festival.date,
        note: festival.note || null,
      },
      title: `${festival.name} ${festival.date.slice(0, 4)} greeting`,
      recentScenes: recentScenesOf(recent),
      scheduledFor: job.draftBy ? new Date(job.draftBy).toISOString() : null,
    },
  };
};

export const festivalWriteStage = async ({ outputs, signal, deps }) => {
  const { plan } = outputs;
  const { data, model, usage } = await deps.claudeJson({
    system: FESTIVAL_SYSTEM_PROMPT,
    prompt: buildFestivalPrompt({
      festival: plan.festival,
      year: plan.festival.date.slice(0, 4),
      recentScenes: plan.recentScenes || [],
    }),
    schema: festivalSchema,
    maxTokens: 4000,
    effort: "low",
    timeoutMs: 90 * 1000,
    signal,
  });
  const problem = captionProblem(data.caption);
  if (problem) throw new StageError("INVALID_CAPTION", problem);
  checkScene(data.scene, plan.recentScenes || []);
  return {
    output: {
      blog: { title: plan.title },
      banner: {
        eyebrow: data.eyebrow.trim(),
        headline: data.headline.trim(),
        subline: data.subline.trim(),
      },
      caption: data.caption.trim(),
      altText: data.altText.trim(),
      scene: data.scene.trim(),
      model,
      usage,
    },
  };
};

export const festivalImageStage = async ({
  job,
  outputs,
  settings,
  signal,
  deps,
}) => ({
  output: await photoOutput({
    job,
    use: "festivals",
    scene: outputs.write.scene,
    settings,
    signal,
    deps,
  }),
});

export const festivalDraftStage = async ({ job, outputs, settings, deps }) => {
  const { plan } = outputs;
  const { post, media } = await createDraft({
    job,
    outputs,
    deps,
    settings,
    campaign: {
      topic: `${plan.festival.name} greeting`,
      slot: "festival",
      blogTitle: null,
    },
    title: plan.title,
    notes: `Festival greeting for ${plan.festival.name} on ${plan.festival.date}. Check the greeting and the photo, then approve and publish on the day.`,
    origin: { contentJob: job.key, festival: plan.festival.name },
  });
  return {
    output: {
      postId: post.postId,
      status: post.status,
      imageUrl: post.image?.imageUrl || null,
      mediaId: media.mediaId,
      festival: plan.festival.name,
    },
  };
};

export const instagramFestivalChannel = Object.freeze({
  name: "instagram_festival",
  stages: Object.freeze({
    plan: festivalPlanStage,
    write: festivalWriteStage,
    image: festivalImageStage,
    brand: squareBrandStage,
    validate: squareCheckStage,
    draft: festivalDraftStage,
  }),
});

// --- instagram_studio ------------------------------------------------------
// On demand from CRM → Blog Automation → Image studio ("Generate"):
//   plan     - the topic (or a blog's title and summary) and the staff note
//   write    - Claude writes the concept: headline, scene, caption, alt text
//              (a "same concept" requeue reuses the earlier concept as is)
//   image    - OpenAI GPT Image makes the photo from that same scene (one
//              paid request per job; a retry reuses the stored picture)
//   brand    - the real WHITE logo file and the headline on the photo
//   validate - size, logo zone, caption
//   draft    - Instagram draft in Social Posts, waiting for approval

const studioConcept = (concept) => ({
  eyebrow: String(concept.eyebrow || "").trim(),
  headline: String(concept.headline || "").trim(),
  subline: String(concept.subline || "").trim(),
  scene: String(concept.scene || "").trim(),
  // Older concepts have no subjects/people: the plain photo prompt is used.
  subjects: (Array.isArray(concept.subjects) ? concept.subjects : [])
    .map((s) => ({
      name: String(s?.name || "").trim(),
      look: String(s?.look || "").trim(),
    }))
    .filter((s) => s.name && s.look),
  people: String(concept.people || "").trim() || null,
  caption: String(concept.caption || "").trim(),
  altText: String(concept.altText || "").trim(),
});

// Claude asks per write attempt: a scene too close to a recent post is
// asked for again once, with that post named, before the attempt fails.
const STUDIO_SCENE_ASKS = 2;

export const studioPlanStage = async ({ job, deps }) => {
  const request = job.studio || {};
  let blog = null;
  if (request.blogId) {
    const row = await deps.repo.loadBlogForBanner(request.blogId);
    if (!row)
      throw permanent("BLOG_NOT_FOUND", `Blog ${request.blogId} not found`);
    blog = {
      id: String(row._id),
      title: row.title || null,
      shortDescription: row.shortDescription || row.summary || null,
    };
  }
  const topic = String(request.topic || blog?.title || "").trim();
  if (!topic)
    throw permanent("TOPIC_MISSING", `${job.key} has no topic or blog`);
  const concept = request.concept?.scene
    ? studioConcept(request.concept)
    : null;
  return {
    output: {
      title: (concept?.headline || topic).slice(0, 150),
      topic,
      blog,
      note: request.note || null,
      fromJob: request.fromJob || null,
      requestedBy: request.requestedBy || null,
      concept,
      recentScenes: concept ? [] : recentScenesOf(await loadRecent(deps)),
      scheduledFor: null,
    },
  };
};

export const studioWriteStage = async ({ outputs, signal, deps }) => {
  const { plan } = outputs;
  let concept = plan.concept;
  let model = null;
  let usage = null;
  if (!concept) {
    const recentScenes = plan.recentScenes || [];
    let avoid = null;
    for (let ask = 1; ask <= STUDIO_SCENE_ASKS; ask += 1) {
      const result = await deps.claudeJson({
        system: INSTAGRAM_SYSTEM_PROMPT,
        prompt: buildStudioPrompt({
          topic: plan.topic,
          blog: plan.blog,
          note: plan.note,
          recentScenes,
          avoid,
        }),
        schema: studioSchema,
        maxTokens: 4000,
        effort: "low",
        timeoutMs: 90 * 1000,
        signal,
      });
      concept = studioConcept(result.data);
      ({ model, usage } = result);
      const similar = similarScene(concept.scene, recentScenes);
      if (!similar) break;
      if (ask === STUDIO_SCENE_ASKS) checkScene(concept.scene, recentScenes);
      avoid = similar.scene;
    }
  }
  const problem = captionProblem(concept.caption);
  if (problem)
    throw plan.concept
      ? permanent("INVALID_CAPTION", problem)
      : new StageError("INVALID_CAPTION", problem);
  return {
    output: {
      blog: { title: plan.title },
      banner: {
        eyebrow: concept.eyebrow,
        headline: concept.headline,
        subline: concept.subline,
      },
      caption: concept.caption,
      altText: concept.altText,
      scene: concept.scene,
      subjects: concept.subjects,
      people: concept.people,
      conceptReused: Boolean(plan.concept),
      model: model || (plan.concept ? "reused" : null),
      usage,
    },
  };
};

export const studioImageStage = async ({
  job,
  outputs,
  settings,
  signal,
  deps,
}) => ({
  output: await photoOutput({
    job,
    use: "studio",
    scene: outputs.write.scene,
    settings,
    signal,
    deps,
    provider: studioProviderFor(settings),
    // The products the concept is about lead the GPT Image prompt.
    promptFor: (variation) =>
      buildStudioPhotoPrompt({
        scene: outputs.write.scene,
        subjects: outputs.write.subjects,
        people: outputs.write.people,
        variation,
      }),
    // Staff asked for this picture: no "too like a recent post" check that
    // would throw away a picture already paid for.
    recent: [],
  }),
});

export const studioDraftStage = async ({ job, outputs, settings, deps }) => {
  const { plan } = outputs;
  const { post, media } = await createDraft({
    job,
    outputs,
    deps,
    settings,
    campaign: {
      topic: plan.topic || plan.title,
      slot: "studio",
      blogTitle: plan.blog?.title || null,
    },
    title: plan.title,
    notes: `Made in Image studio${plan.requestedBy ? ` by ${plan.requestedBy}` : ""} for "${plan.topic}"${plan.blog?.id ? ` (blog ${plan.blog.id})` : ""}. Review the caption and picture, then approve and publish.`,
    origin: {
      contentJob: job.key,
      blogId: plan.blog?.id || undefined,
    },
  });
  return {
    output: {
      postId: post.postId,
      status: post.status,
      imageUrl: post.image?.imageUrl || null,
      mediaId: media.mediaId,
      blogId: plan.blog?.id || null,
    },
  };
};

export const instagramStudioChannel = Object.freeze({
  name: "instagram_studio",
  stages: Object.freeze({
    plan: studioPlanStage,
    write: studioWriteStage,
    image: studioImageStage,
    brand: squareBrandStage,
    validate: squareCheckStage,
    draft: studioDraftStage,
  }),
});
