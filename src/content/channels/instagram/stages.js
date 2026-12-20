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
import { buildArtPrompt } from "../../creative/artPrompt.js";
import {
  directionFromLegacyConcept,
  keepKnownCatalogueIds,
  normalizeDirection,
} from "../../creative/direction.js";
import { renderEditorial } from "../../creative/editorial.js";
import {
  cinematicCheckRows,
  layoutOf,
  renderCinematic,
} from "../../creative/cinematic.js";
import { attachRequired } from "../../creative/topics.js";
import { CREATIVE_VERSION, EDITORIAL_FRAMES } from "../../creative/system.js";
import {
  checkArtwork,
  compositeCheckRows,
} from "../../creative/visualCheck.js";
import { StageError, toStageError } from "../blog/stages.js";
import {
  slideArtOutputs,
  slideBrandOutput,
  slideSettings,
  slideTextFromClaude,
} from "./slides.js";
import {
  FESTIVAL_SYSTEM_PROMPT,
  INSTAGRAM_SYSTEM_PROMPT,
  buildCaptionPrompt,
  buildFestivalPrompt,
  buildFestivalCreativePrompt,
  buildSquareCreativePrompt,
  buildStudioCreativePrompt,
  buildStudioPrompt,
  captionSchema,
  festivalCreativeSchema,
  festivalSchema,
  photoCaptionSchema,
  squareCreativeSchema,
  squareSlidesSchema,
  buildSquareSlidesPrompt,
  studioCreativeSchema,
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
  references = [],
  firstVariation = 0,
  // Ledger key part: "image" for the post's picture; extra pictures of the
  // same job (a slide's own photo) use their own tag so they never collide.
  keyTag = "image",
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
    // With catalogue photos (creative v2) the picture is an edit with
    // those references; otherwise a plain generation.
    generate = ({ prompt, variation, signal: requestSignal }) => {
      const request = {
        key: `${job?.key || "job"}:${keyTag}:v${variation}`,
        jobKey: job?.key || null,
        purpose: PURPOSE[use] || "instagram_square",
        prompt,
        size: reelMode(settings) ? "1024x1536" : "1024x1024",
        signal: requestSignal,
      };
      return references.length
        ? deps.imageService.edit({ ...request, references })
        : deps.imageService.generate(request);
    };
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
      firstVariation,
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
    ...(provider === "openai" && references.length
      ? { references: references.length }
      : {}),
    ...(provider === "openai"
      ? {
          generationKey: photo.key,
          costUsd: photo.costUsd,
          fromLedger: Boolean(photo.reused),
        }
      : {}),
  };
};

// --- Creative system v2 ------------------------------------------------------

const CREATIVE_DEFAULTS = Object.freeze({
  editorial: true,
  layout: "cinematic",
  productReferences: true,
  visualCheck: true,
  maxImageTries: 2,
});

export const creativeOptions = (settings) => ({
  ...CREATIVE_DEFAULTS,
  ...(settings?.social?.creative || {}),
});

// Editorial layout only for creatives made with the v2 direction and a
// generated photo (older jobs and illustration fallbacks keep their layout).
export const isEditorial = (outputs) =>
  Number(outputs?.write?.creative?.version) >= 2 &&
  Boolean(outputs?.write?.direction) &&
  outputs?.image?.kind === "photo";

const artFrame = (settings) =>
  reelMode(settings) ? EDITORIAL_FRAMES.reel : EDITORIAL_FRAMES.square;

const MAX_REFERENCES = 2;

// Catalogue photos of the products Claude named (catalogueId), as
// references for GPT Image. A photo that can't be read is skipped.
export const loadReferences = async ({
  direction,
  products = [],
  deps,
  log,
}) => {
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const ordered = [...direction.subjects].sort((a, b) =>
    a.role === b.role ? 0 : a.role === "hero" ? -1 : 1,
  );
  const references = [];
  const used = [];
  for (const subject of ordered) {
    if (references.length >= MAX_REFERENCES) break;
    const product = subject.catalogueId ? byId.get(subject.catalogueId) : null;
    if (!product?.photoUrl) continue;
    try {
      const raw = await deps.download(product.photoUrl);
      const { default: sharp } = await import("sharp");
      const buffer = await sharp(raw, { limitInputPixels: 50_000_000 })
        .rotate()
        .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: 88 })
        .toBuffer();
      references.push({ buffer, mimeType: "image/jpeg" });
      used.push({ productId: product.id, title: product.title });
    } catch (error) {
      log?.warn?.(
        "content-automation: catalogue reference skipped:",
        error?.message,
      );
    }
  }
  return { references, used };
};

// One checked artwork: GPT Image makes it from the direction, Claude checks
// it; a rejected picture is made again (a new paid request with the
// problems named) up to maxImageTries, each inside the budget and the daily
// limit. Every picture rejected is listed; none becomes a post.
const creativeImageOutput = async ({
  job,
  outputs,
  settings,
  signal,
  deps,
  use,
  provider,
  recent,
  topic,
}) => {
  const options = creativeOptions(settings);
  const { direction } = outputs.write;
  const frame = artFrame(settings);
  const chosen =
    provider === undefined ? photoProviderFor(settings, use) : provider;
  const { references, used } =
    options.productReferences && chosen === "openai"
      ? await loadReferences({
          direction,
          products: outputs.plan?.products || [],
          deps,
        })
      : { references: [], used: [] };
  const tries = options.visualCheck ? options.maxImageTries : 1;
  const rejected = [];
  let retryNote = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    let photo;
    try {
      photo = await photoOutput({
        job,
        scene: direction.scene,
        use,
        settings,
        signal,
        deps,
        provider: chosen,
        recent,
        references,
        firstVariation: attempt,
        promptFor: (variation) =>
          buildArtPrompt({
            direction,
            frame,
            variation,
            references,
            retryNote,
          }),
      });
    } catch (error) {
      if (signal?.aborted || attempt === 0) throw error;
      // A later try refused (budget, daily limit, provider): stop; the
      // rejected picture is never used.
      throw permanent(
        "VISUAL_CHECK_FAILED",
        `The picture was rejected (${rejected.map((r) => r.failures.join(", ")).join(" | ")}) and no new picture could be made: ${String(error?.message || error).slice(0, 160)}`,
      );
    }
    const common = {
      ...photo,
      frame: frame.id,
      catalogueReferences: used,
      rejected,
    };
    if (!options.visualCheck)
      return { ...common, check: { skipped: true, passed: null } };
    let check;
    try {
      const buffer = await deps.download(photo.url);
      check = await checkArtwork({
        claudeJson: deps.claudeJson,
        buffer,
        topic,
        headline: outputs.write.banner?.headline || null,
        direction,
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // The next attempt reuses the stored picture (no new payment).
      throw new StageError(
        "VISUAL_CHECK_UNAVAILABLE",
        `The visual check couldn't run: ${String(error?.message || error).slice(0, 160)}`,
      );
    }
    const summary = {
      passed: check.passed,
      score: check.score,
      failures: check.failures,
      warnings: check.warnings,
      problems: check.problems,
      summary: check.summary,
      model: check.model,
    };
    if (check.passed)
      return {
        ...common,
        check: summary,
        productBox: check.productBox,
        detailBox: direction.detail ? check.detailBox : null,
        subjects: check.subjects || [],
      };
    rejected.push({
      url: photo.url,
      variation: photo.variation,
      score: check.score,
      failures: check.failures,
    });
    retryNote = [...check.failures, ...check.problems].join("; ").slice(0, 400);
  }
  throw permanent(
    "VISUAL_CHECK_FAILED",
    `Rejected by the visual check (${rejected.length} ${rejected.length === 1 ? "picture" : "pictures"}): ${rejected.map((r) => `${r.failures.join(", ")} (score ${r.score}/10)`).join(" | ")}`.slice(
      0,
      600,
    ),
  );
};

const storeRendered = async (deps, rendered, folder) => {
  const hash = sha256(rendered.buffer);
  const stored = await deps.uploader.uploadImage(rendered.buffer, {
    publicId: `aquakart/content/${folder}/${hash.slice(0, 32)}`,
  });
  return { stored, hash };
};

// Editorial brand: the same artwork rendered into the post's frames (4:5
// feed + 9:16 Reel in Reel mode, else the square) with the real WHITE logo
// file on navy. No extra paid picture.
const editorialBrandOutput = async ({ outputs, settings, deps, text }) => {
  const fonts = await deps.checkFonts();
  if (!fonts.ok)
    throw permanent(
      "FONTS_MISSING",
      `Banner fonts missing: ${fonts.missing.join(", ")}`,
    );
  const { logo: logoSettings } = settings.images;
  const [art, logo] = await Promise.all([
    deps.download(outputs.image.url),
    deps.loadLogo(logoSettings.whiteUrl),
  ]);
  const common = {
    art,
    logo,
    eyebrow: text.eyebrow,
    headline: text.headline,
    subline: text.subline,
    widthPercent: logoSettings.widthPercent,
    clearSpaceRatio: logoSettings.clearSpaceRatio,
    detailBox: outputs.image.detailBox || null,
    productBox: outputs.image.productBox || null,
    // Faces, people, pets and products to keep out of the dark fade. Older
    // jobs have none: the renderer then estimates the busy area itself.
    subjects: outputs.image.subjects?.length ? outputs.image.subjects : null,
  };
  const vertical = outputs.image.portrait === true;
  // Cinematic (composition v4, the default): rounded photo card, info row
  // (headline, aquakart.co.in, logo) and the 10 % watermark; the subline
  // is the short answer above the row.
  const cinematic = layoutOf(settings) === "cinematic";
  const render = cinematic
    ? ({ frame }) =>
        renderCinematic({
          art,
          logo,
          content: {
            eyebrow: text.eyebrow,
            headline: text.headline,
            lead: text.subline,
          },
          widthPercent: logoSettings.widthPercent,
          frame,
          detailBox: common.detailBox,
          productBox: common.productBox,
          subjects: common.subjects,
        })
    : (options) => renderEditorial({ ...common, ...options });
  const main = await render({ frame: vertical ? "feed" : "square" });
  const { stored, hash } = await storeRendered(
    deps,
    main,
    vertical ? "feed" : "square",
  );
  let reel = null;
  if (vertical) {
    const art9x16 = await render({ frame: "reel" });
    const saved = await storeRendered(deps, art9x16, "reel-art");
    reel = {
      url: saved.stored.secure_url,
      publicId: saved.stored.public_id,
      sha256: saved.hash,
      width: art9x16.width,
      height: art9x16.height,
      bytes: art9x16.bytes,
      layout: art9x16.layout,
      checks: art9x16.checks,
    };
  }
  return {
    output: {
      url: stored.secure_url,
      publicId: stored.public_id,
      sha256: hash,
      width: main.width,
      height: main.height,
      bytes: main.bytes,
      quality: main.quality,
      layout: main.layout,
      checks: main.checks,
      reel,
    },
    asset: {
      kind: "branded",
      provider: outputs.image.provider,
      mimeType: "image/jpeg",
      width: main.width,
      height: main.height,
      bytes: main.bytes,
      sha256: hash,
      publicId: stored.public_id,
      url: stored.secure_url,
    },
  };
};

const brandOutput = async ({ outputs, settings, deps, text }) => {
  if (isEditorial(outputs))
    return editorialBrandOutput({ outputs, settings, deps, text });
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
    // Slide Reel: every slide's logo, contrast and margins, and Claude's
    // review (only slides that passed are kept, so these are informative).
    ...(brand.slides?.kept
      ? [
          ...brand.slides.rows,
          {
            id: "slide_review",
            ok: brand.slides.review?.passed === true,
            detail: `Slides reviewed: ${brand.slides.review?.summary || "relevant, readable and accurate"}`,
          },
        ]
      : []),
    // Creative v2: the composite checks the renderer measured, and the
    // visual check of the artwork. A v2 photo without a passed (or
    // deliberately switched off) check is never marked ready.
    ...(brand.layout?.kind === "editorial"
      ? [
          ...compositeCheckRows(brand, "Picture"),
          ...cinematicCheckRows(brand, "Picture"),
          ...(brand.reel
            ? [
                ...compositeCheckRows(brand.reel, "Reel artwork"),
                ...cinematicCheckRows(brand.reel, "Reel artwork"),
              ]
            : []),
          {
            id: "visual_check",
            ok:
              outputs.image?.check?.passed === true ||
              outputs.image?.check?.skipped === true,
            detail:
              outputs.image?.check?.passed === true
                ? `Visual check passed (${outputs.image.check.score}/10): ${outputs.image.check.summary || "relevant, right product, prominent"}`
                : outputs.image?.check?.skipped
                  ? "Visual check switched off in Settings"
                  : "Visual check did not pass",
          },
        ]
      : []),
  ];
  const failed = checks.filter((c) => !c.ok);
  if (failed.length)
    throw permanent(
      "VALIDATION_FAILED",
      `Instagram post not ready: ${failed.map((c) => c.detail).join("; ")}`,
    );
  const warnings = [
    ...(outputs.image?.fallback
      ? [`No photo, used the blog illustration: ${outputs.image.fallback}`]
      : []),
    ...(outputs.image?.check?.skipped
      ? [
          "The visual check is switched off: look at the picture carefully before approving",
        ]
      : []),
    ...(outputs.image?.check?.warnings || []).map((w) => `Visual check: ${w}`),
    ...(outputs.image?.rejected?.length
      ? [
          `${outputs.image.rejected.length} earlier ${outputs.image.rejected.length === 1 ? "picture was" : "pictures were"} rejected by the visual check`,
        ]
      : []),
    ...(outputs.image?.slideNotes || []),
    ...(slidesReview(outputs)
      ? [`NEEDS REVIEW: ${slidesReview(outputs)}`]
      : []),
    ...(brand.checks?.inset?.startsWith?.("dropped")
      ? ["Detail inset left out: it would have covered the product"]
      : []),
  ];
  const review = slidesReview(outputs);
  return {
    output: {
      ok: true,
      checks,
      warnings,
      ...(review ? { needsReview: review } : {}),
    },
  };
};

// The reason a post that should have been a slide Reel needs a person:
// its slide pictures failed, or its slides didn't pass. Never a silent
// single-picture Reel (null when slides weren't expected or were kept).
export const slidesReview = (outputs) => {
  if (!outputs?.write?.slides?.length) return null;
  if (outputs.brand?.slides?.kept) return null;
  const reason =
    outputs.brand?.slides?.reason ||
    outputs.image?.slidesSkipped ||
    (outputs.image?.slides?.length ? null : "the slide pictures weren't made");
  return reason
    ? `the multi-slide Reel couldn't be made (${String(reason).slice(0, 300)}). No Reel was prepared: fix the slides or make the Reel in Social Posts before approving.`
    : null;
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
  const review = slidesReview(outputs);
  if (review) warnings.push(`NEEDS REVIEW: ${review}`);
  if (reelMode(settings) && deps.socialV2) {
    // Editorial artwork: the Reel may move only the picture area (the
    // headline and logo stay still) with the motion Claude chose.
    const creative = isEditorial(outputs)
      ? {
          version: CREATIVE_VERSION,
          composition: outputs.write.direction.composition,
          motion: outputs.write.direction.motion,
          motionArea: brand.reel?.layout?.motionArea || null,
        }
      : null;
    if (!review)
      try {
        await deps.socialV2.prepareReel(post.postId, {
          ...(campaign || { topic: title }),
          ...(creative ? { creative } : {}),
          ...(brand.slides?.kept
            ? {
                slides: {
                  ...brand.slides.config,
                  direction: outputs.write.direction,
                },
              }
            : {}),
        });
      } catch (error) {
        const why = String(error?.message || error).slice(0, 160);
        warnings.push(
          brand.slides?.kept
            ? `NEEDS REVIEW: the slide Reel was refused (${why}); no single-picture Reel was made`
            : `Reel not prepared: ${why}`,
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
  // Creative v2: the blog's catalogue products (title, category, photo).
  const creative = photo && creativeOptions(settings).editorial;
  const productIds = [
    write.blog.productId,
    ...(Array.isArray(write.blog.suggestedProductIds)
      ? write.blog.suggestedProductIds
      : []),
  ].filter(Boolean);
  let products = [];
  if (creative && productIds.length && deps.repo?.loadProductRefs) {
    try {
      products = await deps.repo.loadProductRefs(productIds);
    } catch {
      products = [];
    }
  }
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
      creative,
      products,
      category: products[0]?.category || null,
      // Multi-slide educational Reel (Reel mode + editorial + slides on):
      // the blog's summary, takeaways and opening text for the slide words.
      ...(creative && slideSettings(settings)
        ? {
            slides: { count: slideSettings(settings).count },
            summary: plainText(write.blog.summary, 600) || null,
            highlights: (Array.isArray(write.blog.keyHighlights)
              ? write.blog.keyHighlights
              : []
            )
              .map((h) => plainText(h, 200))
              .filter(Boolean)
              .slice(0, 6),
            excerpt: plainText(write.blog.description, 2500) || null,
          }
        : {}),
      recentScenes: photo ? recentScenesOf(await loadRecent(deps)) : [],
      scheduledFor: source.job.draftBy
        ? new Date(source.job.draftBy).toISOString()
        : null,
    },
  };
};

const plainText = (value, max) =>
  String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

// Creative v2 write: caption + Claude's creative direction (+ the words of
// each slide when the post is a multi-slide Reel).
const squareCreativeWrite = async ({ plan, signal, deps }) => {
  const withSlides = Boolean(plan.slides);
  const { data, model, usage } = await deps.claudeJson({
    system: INSTAGRAM_SYSTEM_PROMPT,
    prompt: withSlides
      ? buildSquareSlidesPrompt(plan)
      : buildSquareCreativePrompt(plan),
    schema: withSlides ? squareSlidesSchema : squareCreativeSchema,
    maxTokens: withSlides ? 8000 : 6000,
    effort: "low",
    timeoutMs: 120 * 1000,
    signal,
  });
  const problem = captionProblem(data.caption);
  if (problem) throw new StageError("INVALID_CAPTION", problem);
  const direction = attachRequired(
    keepKnownCatalogueIds(normalizeDirection(data.direction), plan.products),
    {
      title: plan.title,
      keyword: plan.keyword,
      summary: plan.shortDescription || plan.summary,
      category: plan.category,
      excerpt: plan.excerpt,
    },
  );
  if (!direction)
    throw new StageError(
      "INVALID_OUTPUT",
      "Claude's creative direction has no products or scene",
    );
  checkScene(direction.scene, plan.recentScenes || []);
  return {
    output: {
      blog: { title: plan.title },
      banner: plan.banner,
      caption: data.caption.trim(),
      altText: data.altText.trim(),
      scene: direction.scene,
      direction,
      creative: { version: CREATIVE_VERSION },
      ...(withSlides
        ? (() => {
            const slides = slideTextFromClaude(data.slides, plan.slides.count);
            return slides ? { slides } : {};
          })()
        : {}),
      model,
      usage,
    },
  };
};

export const squareWriteStage = async ({ outputs, signal, deps }) => {
  const { plan } = outputs;
  if (plan.photo && plan.creative)
    return squareCreativeWrite({ plan, signal, deps });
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
  const topic = plan.keyword ? `${plan.title} (${plan.keyword})` : plan.title;
  try {
    const output = write.direction
      ? await creativeImageOutput({
          job,
          outputs,
          settings,
          signal,
          deps,
          use: "instagram",
          topic,
        })
      : await photoOutput({
          job,
          scene: write.scene,
          use: "instagram",
          settings,
          signal,
          deps,
        });
    // Slide pictures. Never loses the post: on any failure the Reel stays
    // a single picture and the reason is a warning.
    if (write.slides?.length && output.portrait) {
      try {
        const { arts, notes } = await slideArtOutputs({
          job,
          outputs,
          hero: output,
          settings,
          signal,
          deps,
          makePhoto: photoOutput,
          topic,
        });
        output.slides = arts;
        if (notes.length) output.slideNotes = notes;
      } catch (error) {
        if (signal?.aborted) throw error;
        output.slidesSkipped = `Slide pictures failed: ${String(error?.message || error).slice(0, 160)}`;
      }
    }
    return { output };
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

export const squareBrandStage = async ({
  job,
  outputs,
  settings,
  deps,
  signal,
}) => {
  const result = await brandOutput({
    outputs,
    settings,
    deps,
    text: outputs.write.banner,
  });
  if (!outputs.image?.slides?.length || !result.output?.reel) return result;
  const { plan } = outputs;
  let slides;
  try {
    const made = await slideBrandOutput({
      outputs,
      settings,
      deps,
      signal,
      topic: plan.keyword ? `${plan.title} (${plan.keyword})` : plan.title,
    });
    // Claude's slide review may pass another time: the job retries the
    // brand stage (no new paid picture) before it flags the draft.
    if (!made.kept && made.retry && (job?.attempts || 0) + 1 < MAX_ATTEMPTS)
      throw new StageError(
        "SLIDES_NOT_READY",
        `Slides not ready yet, trying again: ${made.reason}`,
      );
    slides = {
      kept: made.kept,
      reason: made.reason || null,
      items: made.items || [],
      rows: made.rows || [],
      review: made.review || null,
      ...(made.kept
        ? {
            config: {
              slides: made.set.slides,
              transition: made.set.transition,
              layout: made.set.layout,
            },
          }
        : {}),
    };
  } catch (error) {
    if (signal?.aborted || error?.code === "SLIDES_NOT_READY") throw error;
    slides = {
      kept: false,
      reason: `Slides couldn't be made: ${String(error?.message || error).slice(0, 160)}`,
    };
  }
  return { ...result, output: { ...result.output, slides } };
};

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
    notes: `${slidesReview(outputs) ? `NEEDS REVIEW: ${slidesReview(outputs)} ` : ""}Automated Instagram post for ${plan.sourceJob}${plan.blogId ? ` (blog ${plan.blogId})` : ""}. Review the caption, then approve and publish.`,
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

export const festivalPlanStage = async ({ job, settings, deps }) => {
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
      creative: creativeOptions(settings).editorial,
      recentScenes: recentScenesOf(recent),
      scheduledFor: job.draftBy ? new Date(job.draftBy).toISOString() : null,
    },
  };
};

const festivalCreativeWrite = async ({ plan, signal, deps }) => {
  const { data, model, usage } = await deps.claudeJson({
    system: FESTIVAL_SYSTEM_PROMPT,
    prompt: buildFestivalCreativePrompt({
      festival: plan.festival,
      year: plan.festival.date.slice(0, 4),
      recentScenes: plan.recentScenes || [],
    }),
    schema: festivalCreativeSchema,
    maxTokens: 6000,
    effort: "low",
    timeoutMs: 120 * 1000,
    signal,
  });
  const problem = captionProblem(data.caption);
  if (problem) throw new StageError("INVALID_CAPTION", problem);
  const direction = attachRequired(normalizeDirection(data.direction), {
    title: `${plan.festival.name} greeting`,
    occasion: plan.festival.name,
    summary: plan.festival.note,
  });
  if (!direction)
    throw new StageError(
      "INVALID_OUTPUT",
      "Claude's creative direction has no subjects or scene",
    );
  checkScene(direction.scene, plan.recentScenes || []);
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
      scene: direction.scene,
      direction,
      creative: { version: CREATIVE_VERSION },
      model,
      usage,
    },
  };
};

export const festivalWriteStage = async ({ outputs, signal, deps }) => {
  const { plan } = outputs;
  if (plan.creative) return festivalCreativeWrite({ plan, signal, deps });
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
  output: outputs.write.direction
    ? await creativeImageOutput({
        job,
        outputs,
        settings,
        signal,
        deps,
        use: "festivals",
        topic: `${outputs.plan.festival.name} greeting (${outputs.plan.festival.date})`,
      })
    : await photoOutput({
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
  // Creative v2 concepts carry Claude's direction; older ones get one built
  // from their subjects (null when they have none: the older layout).
  direction:
    normalizeDirection(concept.direction) ||
    directionFromLegacyConcept(concept),
});

// Claude asks per write attempt: a scene too close to a recent post is
// asked for again once, with that post named, before the attempt fails.
const STUDIO_SCENE_ASKS = 2;

export const studioPlanStage = async ({ job, settings, deps }) => {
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
      productIds: [row.product, ...(row.relatedProducts || [])]
        .filter(Boolean)
        .map(String),
    };
  }
  const topic = String(request.topic || blog?.title || "").trim();
  if (!topic)
    throw permanent("TOPIC_MISSING", `${job.key} has no topic or blog`);
  const concept = request.concept?.scene
    ? studioConcept(request.concept)
    : null;
  // Creative v2 unless switched off, or a "same concept" requeue of an
  // older concept that has nothing to build a direction from.
  const creative =
    creativeOptions(settings).editorial &&
    (!concept || Boolean(concept.direction));
  let products = [];
  if (creative && blog?.productIds?.length && deps.repo?.loadProductRefs) {
    try {
      products = await deps.repo.loadProductRefs(blog.productIds);
    } catch {
      products = [];
    }
  }
  return {
    output: {
      creative,
      products,
      category: products[0]?.category || null,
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
  if (!concept && plan.creative) {
    const recentScenes = plan.recentScenes || [];
    let avoid = null;
    for (let ask = 1; ask <= STUDIO_SCENE_ASKS; ask += 1) {
      const result = await deps.claudeJson({
        system: INSTAGRAM_SYSTEM_PROMPT,
        prompt: buildStudioCreativePrompt({
          topic: plan.topic,
          blog: plan.blog,
          note: plan.note,
          products: plan.products || [],
          category: plan.category,
          recentScenes,
          avoid,
        }),
        schema: studioCreativeSchema,
        maxTokens: 6000,
        effort: "low",
        timeoutMs: 120 * 1000,
        signal,
      });
      const direction = attachRequired(
        keepKnownCatalogueIds(
          normalizeDirection(result.data.direction),
          plan.products || [],
        ),
        {
          title: plan.topic,
          summary: plan.blog?.shortDescription,
          category: plan.category,
          excerpt: plan.note,
        },
      );
      if (!direction)
        throw new StageError(
          "INVALID_OUTPUT",
          "Claude's creative direction has no products or scene",
        );
      concept = {
        ...studioConcept({ ...result.data, scene: direction.scene }),
        direction,
      };
      ({ model, usage } = result);
      const similar = similarScene(concept.scene, recentScenes);
      if (!similar) break;
      if (ask === STUDIO_SCENE_ASKS) checkScene(concept.scene, recentScenes);
      avoid = similar.scene;
    }
  }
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
      ...(plan.creative && concept.direction
        ? {
            // Shown in the studio queue like older concepts.
            subjects: concept.direction.subjects.map((s) => ({
              name: s.name,
              look: s.look,
            })),
            people: concept.direction.people,
            direction: concept.direction,
            creative: { version: CREATIVE_VERSION },
          }
        : { subjects: concept.subjects, people: concept.people }),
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
  output: outputs.write.direction
    ? await creativeImageOutput({
        job,
        outputs,
        settings,
        signal,
        deps,
        use: "studio",
        provider: studioProviderFor(settings),
        // Staff asked for this picture: no "too like a recent post" check.
        recent: [],
        topic: outputs.plan.topic,
      })
    : await photoOutput({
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
