import { createHash } from "node:crypto";
import sharp from "sharp";
import { normalizeGeneratedBlog, slugify } from "../../../jobs/aiBlogDrafts.js";
import { findSimilar } from "../../lib/dedupe.js";
import { sanitizeSvg } from "../../lib/svg.js";
import { renderBanner } from "../../lib/banner.js";
import {
  SYSTEM_PROMPT,
  articleSchema,
  buildArticlePrompt,
  buildEditorialPrompt,
  buildIllustrationPrompt,
  buildSvgPrompt,
  buildTopicsPrompt,
  svgSchema,
  topicsSchema,
} from "./prompts.js";
import { seoChecks } from "./seo.js";
import { focusForJob } from "./topicMix.js";

// Blog stage handlers. Each gets { job, outputs, settings, signal, deps } and
// returns { output, asset?, job? }; the runner saves it. Everything external
// (Claude, image providers, Cloudinary, the database) comes in through deps,
// and none of it can publish: the last step (Phase 4) creates a draft.

const MAX_TOPIC_TRIES = 5;
const RAW_SIZE = 1024;

export class StageError extends Error {
  constructor(code, message, { retryable = true, details } = {}) {
    super(message);
    this.name = "StageError";
    this.code = code;
    this.retryable = retryable;
    if (details) this.details = details;
  }
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const monthLabel = (now, timeZone) =>
  new Date(now).toLocaleString("en-IN", {
    month: "long",
    year: "numeric",
    timeZone,
  });

// Embeddings are optional: without Cloudflare, dedupe uses slug + trigrams.
const tryEmbed = async (deps, settings, texts, log) => {
  if (!deps.embed) return null;
  try {
    return await deps.embed(settings.dedupe.embeddingModel, texts);
  } catch (error) {
    log?.(
      `embeddings skipped: ${error?.code || ""} ${error?.message || error}`,
    );
    return null;
  }
};

const catalogLines = ({ categories, subCategories, products }) => ({
  categories: categories.flatMap((category) => [
    `${category.title} (categoryId: ${category._id})`,
    ...subCategories
      .filter((sub) => String(sub.category) === String(category._id))
      .map((sub) => `  ${sub.title} (subCategoryId: ${sub._id})`),
  ]),
  products: products.map(
    (p) => `${p.title}${p.brand ? ` [${p.brand}]` : ""} (productId: ${p._id})`,
  ),
});

// plan: reserve a topic that is not a duplicate of an existing blog; ask
// Claude for new topics when the pool is empty. With a topic mix the job
// has a focus (e.g. softeners/filters or RO): topics are picked and asked
// for within it. If none can be found, any topic is used (noted), so the
// slot still gets a blog.
export const planStage = async ({ job, settings, signal, deps }) => {
  const { repo, claudeJson, clock = Date.now } = deps;
  const notes = [];
  const embedFn = deps.embed
    ? (texts) => deps.embed(settings.dedupe.embeddingModel, texts)
    : null;
  try {
    await repo.refreshIndex({
      embed: embedFn,
      embeddingModel: settings.dedupe.embeddingModel,
      now: new Date(clock()),
    });
  } catch (error) {
    // Cloudflare missing/failing must not stop planning; titles still index.
    notes.push(`index refresh: ${error?.message || error}`);
    await repo.refreshIndex({
      embed: null,
      embeddingModel: settings.dedupe.embeddingModel,
      now: new Date(clock()),
    });
  }
  const index = await repo.listIndex();
  const focus = await focusForJob(job, settings, repo);
  let useFocus = Boolean(focus);
  if (focus) notes.push(`focus: ${focus.label}`);

  let asked = false;
  for (let attempt = 0; attempt < MAX_TOPIC_TRIES; attempt += 1) {
    let topic =
      (await repo.reservedTopicFor(job._id)) ||
      (await repo.reserveTopic({
        jobId: job._id,
        cooldownDays: settings.dedupe.topicCooldownDays,
        now: new Date(clock()),
        focus: useFocus
          ? { id: focus.id, keywords: focus.keywords || [] }
          : null,
      }));

    if (!topic && !asked) {
      asked = true;
      const catalog = await repo.loadCatalog();
      const { data } = await claudeJson({
        system: SYSTEM_PROMPT,
        prompt: buildTopicsPrompt({
          month: monthLabel(clock(), settings.timezone),
          categories: catalog.categories.map((c) => c.title),
          existingTitles: index.map((e) => e.title).slice(0, 120),
          existingTopics: (await repo.listTopicTitles()).slice(0, 120),
          count: 10,
          focus: useFocus ? focus : null,
        }),
        schema: topicsSchema,
        maxTokens: 8000,
        effort: "low",
        signal,
      });
      const candidates = data.topics.map((t) => ({
        title: t.title,
        keyword: t.primaryKeyword,
        cluster: t.cluster,
        slug: slugify(t.title),
        source: "ai",
        focus: useFocus ? focus.id : null,
      }));
      const vectors = await tryEmbed(
        deps,
        settings,
        candidates.map((c) => c.title),
        (m) => notes.push(m),
      );
      const fresh = candidates.filter(
        (candidate, i) =>
          candidate.slug &&
          !findSimilar(
            { title: candidate.title, embedding: vectors?.[i] },
            index,
            settings.dedupe,
          ).duplicate,
      );
      const kept = await repo.insertTopics(fresh, new Date(clock()));
      notes.push(`generated ${candidates.length} topics, kept ${kept}`);
      continue;
    }
    if (!topic && useFocus) {
      useFocus = false;
      asked = false;
      notes.push(`no usable ${focus.label} topic; using any topic`);
      continue;
    }
    if (!topic)
      throw new StageError(
        "NO_TOPIC",
        "No unused, non-duplicate topic is available",
      );

    const similar = findSimilar({ title: topic.title }, index, settings.dedupe);
    if (similar.duplicate) {
      await repo.blockTopic(topic._id, `Too close to "${similar.match.title}"`);
      notes.push(
        `blocked "${topic.title}" (close to "${similar.match.title}")`,
      );
      continue;
    }
    return {
      output: {
        topicId: String(topic._id),
        title: topic.title,
        keyword: topic.keyword || topic.title,
        cluster: topic.cluster || null,
        focus: focus && useFocus ? focus.id : null,
        avoidTitles: similar.nearest.map((n) => n.title),
        notes,
      },
      job: { topic: topic._id },
    };
  }
  throw new StageError(
    "NO_TOPIC",
    `No usable topic after ${MAX_TOPIC_TRIES} tries`,
  );
};

// write: the full article in the existing blog format, SEO-shaped, then
// checked for duplicates against existing blogs.
export const writeStage = async ({ outputs, settings, signal, deps }) => {
  const { repo, claudeJson, clock = Date.now } = deps;
  const plan = outputs.plan;
  const catalog = await repo.loadCatalog();
  const lines = catalogLines(catalog);
  const { data, model, usage, repaired } = await claudeJson({
    system: SYSTEM_PROMPT,
    prompt: buildArticlePrompt({
      month: monthLabel(clock(), settings.timezone),
      topic: { title: plan.title, keyword: plan.keyword },
      categories: lines.categories,
      products: lines.products,
      avoidTitles: plan.avoidTitles || [],
    }),
    schema: articleSchema,
    maxTokens: 16000,
    effort: "medium",
    timeoutMs: 150 * 1000,
    signal,
  });

  const { blog, error } = normalizeGeneratedBlog(
    {
      title: data.title,
      slug: data.slug,
      shortDescription: data.metaDescription,
      summary: data.summary,
      description: data.html,
      keywords: data.keywords,
      keyphrases: data.keyphrases,
      keyHighlights: data.keyHighlights,
      tags: data.tags,
      notes: `Automated draft. ${data.editorNote}`,
      brand: "Aquakart",
      categoryId: data.categoryId,
      subCategoryId: data.subCategoryId,
      productId: data.productId,
      suggestedProductIds: data.suggestedProductIds,
      suggestedSubCategoryIds: data.suggestedSubCategoryIds,
    },
    catalog,
  );
  if (error) throw new StageError("INVALID_ARTICLE", error);
  blog.titleImageAlt = data.imageAlt.slice(0, 200);

  const notes = [];
  if (repaired?.length) notes.push(`shortened to fit: ${repaired.join(", ")}`);
  const vector = await tryEmbed(
    deps,
    settings,
    [`${blog.title}. ${blog.shortDescription}`],
    (m) => notes.push(m),
  );
  const index = await repo.listIndex();
  const similar = findSimilar(
    { title: blog.title, slug: blog.slug, embedding: vector?.[0] },
    index,
    settings.dedupe,
  );
  if (similar.duplicate)
    throw new StageError(
      "DUPLICATE",
      `"${blog.title}" is too close to existing blog "${similar.match.title}" (${similar.reason})`,
      { details: similar.match },
    );
  if (similar.slugTaken || (await repo.slugExists(blog.slug)))
    blog.slug = await repo.uniqueSlug(blog.slug);

  const { checks, warnings, wordCount } = seoChecks(blog, data.primaryKeyword);
  const failed = checks.filter((c) => !c.ok);
  // Fix-by-rewrite: a retry asks Claude again (the same topic).
  if (failed.length)
    throw new StageError(
      "SEO_CHECK_FAILED",
      `SEO checks failed: ${failed.map((c) => c.detail).join("; ")}`,
    );

  return {
    output: {
      blog,
      primaryKeyword: data.primaryKeyword,
      banner: data.banner,
      model,
      usage,
      wordCount,
      warnings,
      embedding: vector?.[0] || null,
      embeddingModel: vector ? settings.dedupe.embeddingModel : null,
      notes,
    },
  };
};

const svgIllustration = async ({ scene, signal, deps }) => {
  const { data, model } = await deps.claudeJson({
    system:
      "You are a careful vector illustrator. You output only valid, minimal SVG markup.",
    prompt: buildSvgPrompt({ scene }),
    schema: svgSchema,
    maxTokens: 16000,
    effort: "low",
    signal,
  });
  let svg;
  try {
    svg = sanitizeSvg(data.svg);
  } catch (error) {
    throw new StageError("INVALID_SVG", error.message);
  }
  return {
    buffer: Buffer.from(svg),
    mimeType: "image/svg+xml",
    provider: "svg",
    model,
  };
};

// Paid OpenAI images for this kind of job? (settings.imageGeneration)
export const openaiFor = (settings, use) => {
  const gen = settings.imageGeneration;
  return Boolean(
    gen?.provider === "openai" && gen.openai.enabled && gen.openai.useFor[use],
  );
};

// image: the raw illustration (no text, no logo). When OpenAI images are on
// for blog banners, GPT Image makes the artwork first (one paid request per
// job, reused on retries through the ledger key). Otherwise illustration
// mode tries the configured providers (Gemini only when its images are
// switched on), then SVG. After an OpenAI failure only the free SVG path is
// used: no automatic fallback to another paid provider.
export const imageStage = async ({ job, outputs, settings, signal, deps }) => {
  const scene = outputs.write.banner.scene;
  const tried = [];
  let raw = null;
  let paid = null;
  if (openaiFor(settings, "blogBanners") && deps.imageService) {
    try {
      raw = await deps.imageService.generate({
        key: `${job?.key || "job"}:image:openai`,
        jobKey: job?.key || null,
        purpose: "blog_banner",
        prompt: buildEditorialPrompt({ scene }),
        size: "1024x1024",
        signal,
      });
      paid = {
        generationKey: raw.key,
        costUsd: raw.costUsd,
        reused: raw.reused,
      };
    } catch (error) {
      if (signal?.aborted || error?.code === "IN_PROGRESS") throw error;
      tried.push({
        provider: "openai",
        code: error?.code || "ERROR",
        message: String(error?.message || error).slice(0, 200),
      });
    }
  }
  if (!raw && !tried.length && settings.images.mode === "illustration") {
    // Settings from before image providers existed keep Gemini on.
    const geminiOn = settings.imageGeneration
      ? settings.imageGeneration.geminiImagesEnabled === true
      : true;
    for (const provider of settings.images.providerOrder) {
      if (provider === "gemini" && !geminiOn) continue;
      const generate = deps.images?.[provider];
      if (!generate) continue;
      try {
        raw = await generate({
          model: settings.images[`${provider}Model`],
          prompt: buildIllustrationPrompt({ scene }),
          signal,
        });
        break;
      } catch (error) {
        if (signal?.aborted) throw error;
        tried.push({
          provider,
          code: error?.code || "ERROR",
          message: String(error?.message || error).slice(0, 200),
        });
      }
    }
  }
  if (!raw) raw = await svgIllustration({ scene, signal, deps });

  let png;
  try {
    png = await sharp(raw.buffer, {
      density: 144,
      limitInputPixels: 50_000_000,
    })
      .resize(RAW_SIZE, RAW_SIZE, { fit: "cover", position: "attention" })
      .flatten({ background: "#FFFFFF" })
      .png()
      .toBuffer();
  } catch (error) {
    throw new StageError(
      "INVALID_IMAGE",
      `Could not read the ${raw.provider} image: ${error.message}`,
    );
  }
  const hash = sha256(png);
  const uploaded = await deps.uploader.uploadImage(png, {
    publicId: `aquakart/content/raw/${hash.slice(0, 32)}`,
  });
  return {
    output: {
      provider: raw.provider,
      model: raw.model || null,
      tried,
      ...(paid || {}),
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
      sha256: hash,
    },
    asset: {
      kind: "raw",
      provider: raw.provider,
      mimeType: "image/png",
      width: RAW_SIZE,
      height: RAW_SIZE,
      bytes: png.length,
      sha256: hash,
      publicId: uploaded.public_id,
      url: uploaded.secure_url,
    },
  };
};

// brand: compose the 1920x1080 WebP banner with the real logo file.
export const brandStage = async ({ outputs, settings, deps }) => {
  const fonts = await deps.checkFonts();
  if (!fonts.ok)
    throw new StageError(
      "FONTS_MISSING",
      `Banner fonts missing: ${fonts.missing.join(", ")}`,
      { retryable: false },
    );
  const { logo: logoSettings } = settings.images;
  const [illustration, logo] = await Promise.all([
    deps.download(outputs.image.url),
    deps.loadLogo(logoSettings.originalUrl),
  ]);
  const { banner: text } = outputs.write;
  const banner = await renderBanner({
    illustration,
    logo,
    eyebrow: text.eyebrow,
    headline: text.headline,
    subline: text.subline,
    widthPercent: logoSettings.widthPercent,
    clearSpaceRatio: logoSettings.clearSpaceRatio,
  });
  const hash = sha256(banner.buffer);
  const uploaded = await deps.uploader.uploadImage(banner.buffer, {
    publicId: `aquakart/content/banner/${hash.slice(0, 32)}`,
  });
  return {
    output: {
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
      sha256: hash,
      width: banner.width,
      height: banner.height,
      bytes: banner.bytes,
      quality: banner.quality,
      layout: banner.layout,
      fontconfig: fonts.fontconfig,
    },
    asset: {
      kind: "branded",
      provider: outputs.image.provider,
      mimeType: "image/webp",
      width: banner.width,
      height: banner.height,
      bytes: banner.bytes,
      sha256: hash,
      publicId: uploaded.public_id,
      url: uploaded.secure_url,
    },
  };
};

// validate: final gate before the draft step. Re-runs the SEO checks and
// checks the banner; any failure fails the job (no draft is created).
export const validateStage = async ({ outputs }) => {
  const { blog, primaryKeyword } = outputs.write;
  const { checks, warnings, wordCount } = seoChecks(blog, primaryKeyword);
  const brand = outputs.brand || {};
  checks.push(
    {
      id: "banner_size",
      ok: brand.width === 1920 && brand.height === 1080,
      detail: `Banner is ${brand.width}x${brand.height}`,
    },
    {
      id: "banner_url",
      ok: /^https:\/\/res\.cloudinary\.com\//.test(brand.url || ""),
      detail: "Banner stored in Cloudinary",
    },
    {
      id: "banner_logo_zone",
      ok: Boolean(brand.layout?.logoZone),
      detail: "Logo placed in its reserved zone",
    },
  );
  const failed = checks.filter((c) => !c.ok);
  if (failed.length)
    throw new StageError(
      "VALIDATION_FAILED",
      `Not ready for a draft: ${failed.map((c) => c.detail).join("; ")}`,
      { retryable: false },
    );
  return { output: { ok: true, wordCount, checks, warnings } };
};

// Codes from the blog tools that a retry cannot fix.
const PERMANENT_DRAFT_ERRORS = new Set([
  "DUPLICATE_TITLE",
  "VALIDATION_FAILED",
  "SLUG_TAKEN",
  "INSUFFICIENT_SCOPE",
]);

export const toStageError = (error, step) =>
  error instanceof StageError
    ? error
    : new StageError(
        error?.code || "DRAFT_FAILED",
        `${step}: ${error?.message || error}`,
        {
          retryable: !PERMANENT_DRAFT_ERRORS.has(error?.code),
          details: error?.details,
        },
      );

const splitList = (value) =>
  String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

// draft: the last step. Stores the banner through the existing blog media
// pipeline, creates an UNPUBLISHED draft with the existing blog tools (always
// status "draft"), attaches the banner without any logo overlay (the banner
// already carries the real logo), then reads the draft back. If anything is
// off, the draft is deleted again and the step retries. Never publishes.
export const draftStage = async ({ job, outputs, deps }) => {
  const { drafts, repo } = deps;
  const { blog, model } = outputs.write;
  const brand = outputs.brand;
  // Per-attempt keys: after a rollback the next attempt creates afresh.
  const key = (step) => `content:${job.key}:${step}:a${job.attempts || 0}`;

  let media;
  try {
    const banner = await deps.download(brand.url);
    ({ media } = await drafts.uploadBanner({
      buffer: banner,
      // Same bytes, same key: a retry reuses the stored image.
      idempotencyKey: `content:${job.key}:banner:${brand.sha256.slice(0, 24)}`,
    }));
  } catch (error) {
    throw toStageError(error, "Storing the banner failed");
  }

  let blogId;
  try {
    const created = await drafts.createDraft({
      title: blog.title,
      description: blog.description,
      slug: await repo.uniqueSlug(blog.slug),
      shortDescription: blog.shortDescription,
      summary: blog.summary,
      notes: blog.notes,
      brand: blog.brand,
      titleImageAlt: blog.titleImageAlt,
      keywords: splitList(blog.keywords),
      keyphrases: splitList(blog.keyphrases),
      keyHighlights: blog.keyHighlights,
      tags: blog.tags,
      category: blog.category ? String(blog.category) : null,
      subCategory: blog.subCategory ? String(blog.subCategory) : null,
      product: blog.product ? String(blog.product) : null,
      ...(blog.linkSuggestions
        ? {
            linkSuggestions: {
              ...blog.linkSuggestions,
              source: "content-automation",
            },
          }
        : {}),
      modelUsed: model,
      idempotencyKey: key("create"),
    });
    blogId = created.blog.blogId;
  } catch (error) {
    // An earlier attempt of this job already created it (e.g. crashed
    // before saving): adopt that draft instead of failing as a duplicate.
    const existing = error?.details?.blogId;
    if (
      error?.code === "DUPLICATE_CONTENT" &&
      existing &&
      (await repo.isOurDraft(existing))
    )
      blogId = existing;
    else throw toStageError(error, "Creating the draft failed");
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
    const problems = [];
    if (saved.status !== "draft") problems.push(`status is ${saved.status}`);
    if (saved.title !== blog.title) problems.push("title differs");
    if (
      saved.titleImages?.length !== 1 ||
      saved.titleImages[0].id !== media.publicId
    )
      problems.push("banner not attached");
    if ((saved.wordCount || 0) < 900)
      problems.push(`only ${saved.wordCount} words saved`);
    if (problems.length)
      throw new StageError(
        "READBACK_FAILED",
        `Draft check failed: ${problems.join(", ")}`,
      );
  } catch (error) {
    // Roll back: never leave a half-made draft behind.
    try {
      await repo.deleteDraft(blogId);
    } catch (rollbackError) {
      throw new StageError(
        "ROLLBACK_FAILED",
        `${error?.message || error}; removing draft ${blogId} also failed: ${rollbackError?.message}`,
      );
    }
    throw toStageError(error, "Finishing the draft failed");
  }

  if (outputs.plan?.topicId) await repo.markTopicUsed(outputs.plan.topicId);
  return {
    output: {
      blogId: String(blogId),
      slug: saved.slug,
      status: saved.status,
      adminUrl: saved.adminUrl || null,
      mediaId: media.mediaId,
      imageUrl: saved.titleImages[0].secure_url,
    },
    job: { blog: blogId },
  };
};
