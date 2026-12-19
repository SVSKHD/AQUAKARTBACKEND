import { createHash } from "node:crypto";
import {
  addDays,
  localDate,
  monthEnd,
  monthStart,
  weekStart,
} from "../lib/time.js";
import { openaiEdit, openaiGenerate } from "../providers/openai.js";
import {
  OPENAI_IMAGE_MODELS,
  PROVIDER_SIZES,
  costFromUsage,
  estimateImageCost,
} from "./pricing.js";

// Image generation service: every paid picture goes through here, whoever
// asks (blog banners, Instagram posts, festival greetings, the smoke test).
// Claude writes the prompts; this only turns a prompt into a stored picture.
//
// For each request:
//   1. settings + key checked (off or no key -> PENDING_CONFIGURATION)
//   2. ledger row claimed for the caller's idempotency key: a key that
//      already succeeded returns the stored picture without paying again;
//      an uncertain one is refused until staff resolve it
//   3. the estimate is reserved against the cap and the daily limit in one
//      atomic update (concurrent requests cannot overspend)
//   4. one request to OpenAI; no automatic retry, no fallback model, no
//      premium escalation
//   5. the picture is stored in Cloudinary at once, then the real cost from
//      `usage` is settled (or the estimate, when billing is unknown)
//
// Interface (same for any future provider, e.g. a central imaging worker):
//   validateConfig, estimate, generate, edit, getJob, listUsage, budget,
//   cancel (not supported: OpenAI image calls are synchronous), resolve,
//   reconcile.

export const APPROVAL_REQUIRED = true; // every post waits for CRM approval
export const AUTO_PUBLISH = false; // nothing is ever posted automatically
const STALE_RESERVATION_MS = 15 * 60 * 1000;
const MAX_PROMPT = 32000;
// Rows a new attempt may replace (nothing billed, or already accounted for).
const RETRYABLE_ROWS = ["failed", "refused", "abandoned"];

export class ImageGenerationError extends Error {
  constructor(code, message, { retryable = false, billed = "no" } = {}) {
    super(message);
    this.name = "ImageGenerationError";
    this.code = code;
    this.retryable = retryable;
    this.billed = billed;
  }
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const clip = (text, max = 4000) => String(text || "").slice(0, max);

export const rowView = (row) =>
  row && {
    key: row.key,
    provider: row.provider,
    model: row.model,
    operation: row.operation,
    purpose: row.purpose,
    jobKey: row.jobKey,
    status: row.status,
    quality: row.quality,
    complexity: row.complexity,
    size: row.size,
    references: row.references || 0,
    estimatedUsd: row.estimatedUsd || 0,
    costUsd: row.costUsd || 0,
    costSource: row.costSource || "none",
    usage: row.usage || null,
    error: row.error?.code ? row.error : null,
    imageUrl: row.asset?.url || null,
    attempts: row.attempts || 0,
    createdAt: row.createdAt || row.reservedAt || null,
    settledAt: row.settledAt || null,
    resolvedBy: row.resolvedBy || null,
  };

export const createImageService = ({
  getSettings,
  getSecret,
  store,
  uploader,
  download,
  providers = { generate: openaiGenerate, edit: openaiEdit },
  clock = Date.now,
  log = console,
}) => {
  const configOf = async () => {
    const settings = await getSettings();
    return { settings, gen: settings.imageGeneration };
  };

  const periodLimitHit = async ({ budget, day, estimatedUsd }) => {
    if (typeof store.periodSpend !== "function") return null;
    const limits = [
      ["week", budget.weeklyUsd, weekStart(day), addDays(weekStart(day), 6)],
      ["month", budget.monthlyUsd, monthStart(day), monthEnd(day)],
    ];
    for (const [name, limit, fromDay, toDay] of limits) {
      if (typeof limit !== "number") continue;
      const spend = await store.periodSpend({
        provider: "openai",
        fromDay,
        toDay,
      });
      // This request's own claimed row is "reserved" at its estimate, but
      // not yet in the budget; count it once.
      const used = spend.spentUsd + spend.reservedUsd;
      if (used > limit + 1e-9)
        return {
          code: name === "week" ? "WEEKLY_LIMIT" : "MONTHLY_LIMIT",
          message: `The ${name}ly image limit of $${limit} would be passed ($${(used - estimatedUsd).toFixed(2)} used this ${name} + $${estimatedUsd.toFixed(2)} for this picture)`,
        };
    }
    return null;
  };

  const validateConfig = async () => {
    const { settings, gen } = await configOf();
    const problems = [];
    let keySet = false;
    try {
      keySet = Boolean(await getSecret("openai_api_key"));
    } catch (error) {
      problems.push(error?.message || "OpenAI key unreadable");
    }
    if (gen.provider !== "openai")
      problems.push(`Image provider is "${gen.provider}", not OpenAI`);
    if (!gen.openai.enabled) problems.push("OpenAI image generation is off");
    if (!keySet) problems.push("OpenAI API key is not set");
    const budget = await store.budget("openai");
    const remainingUsd = Math.max(
      0,
      gen.budget.capUsd - budget.spentUsd - budget.reservedUsd,
    );
    if (remainingUsd <= 0) problems.push("Image budget cap reached");
    return {
      provider: gen.provider,
      enabled: gen.openai.enabled,
      keySet,
      model: gen.openai.model,
      modelLabel: OPENAI_IMAGE_MODELS[gen.openai.model]?.label || null,
      premiumModel: gen.openai.premiumModel,
      premiumEnabled: gen.openai.premiumEnabled,
      quality: gen.openai.quality,
      complexity: gen.openai.complexity,
      outputFormat: gen.openai.outputFormat,
      geminiImagesEnabled: gen.geminiImagesEnabled,
      approvalRequired: APPROVAL_REQUIRED,
      autoPublish: AUTO_PUBLISH,
      ready: problems.length === 0,
      problems,
      budget: {
        ...budget,
        totalUsd: gen.budget.totalUsd,
        capUsd: gen.budget.capUsd,
        warnBelowUsd: gen.budget.warnBelowUsd,
        dailyLimit: gen.budget.dailyLimit,
        remainingUsd: Math.round(remainingUsd * 1e6) / 1e6,
        low: remainingUsd <= gen.budget.warnBelowUsd,
        today: localDate(clock(), settings.timezone),
        usedToday:
          budget.day === localDate(clock(), settings.timezone)
            ? budget.dayCount
            : 0,
      },
    };
  };

  const modelFor = (gen, premium) => {
    if (!premium) return gen.openai.model;
    if (!gen.openai.premiumEnabled)
      throw new ImageGenerationError(
        "PREMIUM_DISABLED",
        "The premium image model is switched off in settings",
      );
    return gen.openai.premiumModel;
  };

  const estimate = async ({
    prompt = "",
    size = "1024x1024",
    quality,
    premium = false,
    references = [],
  } = {}) => {
    const { gen } = await configOf();
    const model = modelFor(gen, premium);
    const result = estimateImageCost({
      model,
      quality: quality || gen.openai.quality,
      size,
      promptChars: String(prompt).length,
      references,
    });
    return { provider: "openai", model, size, ...result };
  };

  const reuse = async (row) => {
    const buffer = await download(row.asset.url);
    return {
      buffer,
      mimeType: row.asset.mimeType || "image/webp",
      provider: row.provider,
      model: row.model,
      url: row.asset.url,
      publicId: row.asset.publicId,
      sha256: row.asset.sha256,
      usage: row.usage,
      costUsd: row.costUsd,
      estimatedUsd: row.estimatedUsd,
      key: row.key,
      reused: true,
    };
  };

  // A live row for the key: reuse, wait, or stop.
  const handleExisting = async (row) => {
    if (row.status === "succeeded" && row.asset?.url) return reuse(row);
    if (row.status === "succeeded")
      throw new ImageGenerationError(
        "IMAGE_NOT_STORED",
        `Image ${row.key} was made and billed but could not be stored; resolve it in the CRM before trying again`,
      );
    if (row.status === "uncertain")
      throw new ImageGenerationError(
        "UNCERTAIN_OUTCOME",
        `An earlier request for ${row.key} may have been billed (${row.error?.message || "outcome unknown"}); resolve it in the CRM before trying again`,
        { billed: "maybe" },
      );
    // reserved: in flight elsewhere, or a crash mid-request.
    const age = clock() - new Date(row.reservedAt || 0).getTime();
    if (age < STALE_RESERVATION_MS)
      throw new ImageGenerationError(
        "IN_PROGRESS",
        `Image ${row.key} is already being made`,
        { retryable: true },
      );
    await store.settle({
      key: row.key,
      provider: row.provider,
      estimatedUsd: row.estimatedUsd,
      costUsd: row.estimatedUsd,
      set: {
        status: "uncertain",
        costSource: "estimate",
        error: {
          code: "STALE_RESERVATION",
          message: "The server stopped while the request was in flight",
          billed: "maybe",
        },
      },
    });
    throw new ImageGenerationError(
      "UNCERTAIN_OUTCOME",
      `The request for ${row.key} was interrupted; resolve it in the CRM before trying again`,
      { billed: "maybe" },
    );
  };

  const run = async (operation, request) => {
    const {
      key,
      prompt,
      purpose = null,
      jobKey = null,
      size = "1024x1024",
      premium = false,
      references = [],
      signal,
    } = request;
    if (!key || typeof key !== "string")
      throw new ImageGenerationError(
        "BAD_REQUEST",
        "An idempotency key is required",
      );
    if (!prompt || String(prompt).length > MAX_PROMPT)
      throw new ImageGenerationError(
        "BAD_REQUEST",
        `Prompt must be 1-${MAX_PROMPT} characters`,
      );
    if (!PROVIDER_SIZES.includes(size))
      throw new ImageGenerationError(
        "BAD_REQUEST",
        `Size must be one of ${PROVIDER_SIZES.join(", ")}`,
      );

    const { settings, gen } = await configOf();
    // ignoreSwitch: only the single-image smoke test, which is how the
    // provider is validated before it is switched on.
    if (
      gen.provider !== "openai" ||
      (!gen.openai.enabled && request.ignoreSwitch !== true)
    )
      throw new ImageGenerationError(
        "PENDING_CONFIGURATION",
        "Image generation is pending configuration: OpenAI images are switched off",
      );
    const apiKey = await getSecret("openai_api_key");
    if (!apiKey)
      throw new ImageGenerationError(
        "PENDING_CONFIGURATION",
        "Image generation is pending configuration: the OpenAI API key is not set",
      );
    const model = modelFor(gen, premium);
    const quality = request.quality || gen.openai.quality;
    const complexity = request.complexity || gen.openai.complexity;
    const outputFormat = gen.openai.outputFormat;

    const existing = await store.find(key);
    if (existing && !RETRYABLE_ROWS.includes(existing.status))
      return handleExisting(existing);

    const { usd: estimatedUsd } = estimateImageCost({
      model,
      quality,
      size,
      promptChars: prompt.length,
      references,
    });
    const day = localDate(clock(), settings.timezone);
    const claim = await store.claim({
      key,
      provider: "openai",
      model,
      operation,
      purpose,
      jobKey,
      prompt: clip(prompt),
      quality,
      complexity,
      size,
      outputFormat,
      references: references.length,
      estimatedUsd,
      day,
    });
    if (!claim.claimed) return handleExisting(claim.row);

    // Optional weekly / monthly hard limits (Content Calendar). Checked from
    // the ledger before the atomic reserve; the cap and the daily limit stay
    // the atomic guard. A refused request is never sent and costs nothing.
    const period = await periodLimitHit({
      budget: gen.budget,
      day,
      estimatedUsd,
    });
    if (period) {
      await store.refuse(key, { ...period, billed: "no" });
      throw new ImageGenerationError(period.code, period.message);
    }

    const held = await store.reserve({
      provider: "openai",
      usd: estimatedUsd,
      capUsd: gen.budget.capUsd,
      dailyLimit: gen.budget.dailyLimit,
      day,
    });
    if (!held.ok) {
      const message =
        held.reason === "DAILY_LIMIT"
          ? `Daily image limit reached (${gen.budget.dailyLimit} today)`
          : `Image budget cap reached ($${held.budget.spentUsd.toFixed(2)} spent + $${held.budget.reservedUsd.toFixed(2)} in flight of $${gen.budget.capUsd})`;
      await store.refuse(key, { code: held.reason, message, billed: "no" });
      throw new ImageGenerationError(held.reason, message);
    }
    const remaining =
      gen.budget.capUsd - held.budget.spentUsd - held.budget.reservedUsd;
    if (remaining <= gen.budget.warnBelowUsd)
      log.warn?.(
        `content-automation: image budget low, about $${remaining.toFixed(2)} of the cap left (application estimate, not the OpenAI balance)`,
      );

    let raw;
    try {
      raw = await providers[operation]({
        apiKey,
        model,
        prompt,
        size,
        quality,
        complexity,
        outputFormat,
        references,
        signal,
      });
    } catch (error) {
      const billed = error?.billed === "maybe" ? "maybe" : "no";
      const uncertain = error?.code === "UNCERTAIN";
      await store.settle({
        key,
        provider: "openai",
        estimatedUsd,
        costUsd: billed === "maybe" ? estimatedUsd : 0,
        set: {
          status: uncertain ? "uncertain" : "failed",
          costSource: billed === "maybe" ? "estimate" : "none",
          error: {
            code: error?.code || "PROVIDER_ERROR",
            message: clip(error?.message, 500),
            billed,
          },
        },
      });
      throw new ImageGenerationError(
        uncertain ? "UNCERTAIN_OUTCOME" : error?.code || "PROVIDER_ERROR",
        error?.message || "OpenAI request failed",
        // Only a rate limit (nothing billed) may be tried again later.
        { retryable: error?.code === "RATE_LIMITED", billed },
      );
    }

    const fromUsage = costFromUsage(model, raw.usage);
    const costUsd = fromUsage ?? estimatedUsd;
    const hash = sha256(raw.buffer);
    let uploaded = null;
    try {
      uploaded = await uploader.uploadImage(raw.buffer, {
        publicId: `aquakart/content/ai/${hash.slice(0, 32)}`,
      });
    } catch (error) {
      log.error?.(
        `content-automation: storing image ${key} failed:`,
        error?.message,
      );
    }
    await store.settle({
      key,
      provider: "openai",
      estimatedUsd,
      costUsd,
      set: {
        status: "succeeded",
        costSource: fromUsage === null ? "estimate" : "usage",
        usage: raw.usage,
        asset: {
          url: uploaded?.secure_url || null,
          publicId: uploaded?.public_id || null,
          sha256: hash,
          bytes: raw.buffer.length,
          mimeType: raw.mimeType,
        },
      },
    });
    if (!uploaded)
      throw new ImageGenerationError(
        "IMAGE_NOT_STORED",
        `Image ${key} was made but could not be stored; resolve it in the CRM`,
        { billed: "maybe" },
      );
    return {
      buffer: raw.buffer,
      mimeType: raw.mimeType,
      provider: "openai",
      model,
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
      sha256: hash,
      usage: raw.usage,
      costUsd,
      estimatedUsd,
      key,
      reused: false,
    };
  };

  return {
    validateConfig,
    estimate,
    generate: (request) => run("generate", { ...request, references: [] }),
    edit: (request) => run("edit", request),
    async getJob(key) {
      return rowView(await store.find(key));
    },
    async listUsage(options) {
      return (await store.list(options)).map(rowView);
    },
    budget: () => store.budget("openai"),
    // OpenAI image requests are synchronous: there is no queue to cancel.
    async cancel() {
      return { supported: false };
    },
    async resolve(key, { by }) {
      return rowView(await store.resolve(key, { by }));
    },
    async reconcile({ spentUsd, note, by }) {
      return store.reconcile("openai", { spentUsd, note, by });
    },
  };
};
