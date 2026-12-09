import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  OPENAI_API_BASE,
  classifyResponse,
  openaiEdit,
  openaiGenerate,
  testOpenAI,
} from "../src/content/providers/openai.js";
import { PROVIDER_TESTS } from "../src/content/providers/index.js";
import {
  costFromUsage,
  estimateImageCost,
} from "../src/content/images/pricing.js";
import {
  IMAGE_FORMATS,
  fitToFormat,
  toPublishingJpeg,
} from "../src/content/images/formats.js";
import { createImageService } from "../src/content/images/service.js";
import { createMemoryImageStore } from "../src/content/images/store.js";
import {
  DEFAULT_SETTINGS,
  SECRETS,
  mergeSettings,
  validateSettings,
} from "../src/content/settings.js";
import { imageStage } from "../src/content/channels/blog/stages.js";
import {
  festivalImageStage,
  photoProviderFor,
  squareImageStage,
} from "../src/content/channels/instagram/stages.js";
import { fakeUploader } from "./support/contentBlogFakes.js";

// OpenAI GPT Image 2.6: provider client, cost estimates, ledger + budget,
// exact social formats, and the pipeline wiring. Every OpenAI call goes to a
// fake fetch or a fake provider: nothing leaves the process, nothing is
// billed.

const KEY = "sk-test-0123456789abcdefghijklmnop";
const quietLog = { warn() {}, error() {}, info() {} };

const png = (colour = "#0EA5C6", size = 64) =>
  sharp({
    create: { width: size, height: size, channels: 3, background: colour },
  })
    .png()
    .toBuffer();

const settingsWith = (patch = {}) =>
  validateSettings(mergeSettings(structuredClone(DEFAULT_SETTINGS), patch));

const ON = {
  imageGeneration: { openai: { enabled: true } },
};

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const fakeFetch = (handler) => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({
      url,
      method: opts.method || "GET",
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    return handler(url, opts, calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
};

const USAGE = {
  input_tokens: 120,
  input_tokens_details: { text_tokens: 120, image_tokens: 0 },
  output_tokens: 1056,
  total_tokens: 1176,
};

// --- pricing ---------------------------------------------------------------

test("estimates are above the cost from real usage, and grow with size and quality", () => {
  const small = estimateImageCost({
    model: "gpt-image-2.6-flare",
    quality: "medium",
    size: "1024x1024",
    promptChars: 400,
  });
  assert.ok(small.usd > 0 && small.usd < 0.2, `estimate ${small.usd}`);
  const real = costFromUsage("gpt-image-2.6-flare", USAGE);
  // 120 text tokens at $5/M + 1056 output tokens at $30/M
  assert.equal(real, 0.03228);
  assert.ok(small.usd > real);
  const big = estimateImageCost({
    model: "gpt-image-2.6-flare",
    quality: "high",
    size: "1536x1024",
  });
  assert.ok(big.usd > small.usd);
  const withRefs = estimateImageCost({
    model: "gpt-image-2.6-flare",
    references: [{ width: 1024, height: 1024 }],
  });
  assert.ok(withRefs.tokens.imageInput > 0);
  assert.equal(costFromUsage("gpt-image-2.6-flare", null), null);
  // No breakdown: all input counts at the higher image rate.
  assert.equal(
    costFromUsage("gpt-image-2.6-flare", {
      input_tokens: 1000,
      output_tokens: 0,
    }),
    0.008,
  );
});

// --- provider client -------------------------------------------------------

test("generate sends one JSON request with the model, size, quality, complexity and webp, and reads usage", async () => {
  const image = await png();
  const fetchImpl = fakeFetch(() =>
    jsonResponse(200, {
      data: [{ b64_json: image.toString("base64") }],
      output_format: "webp",
      usage: USAGE,
    }),
  );
  const result = await openaiGenerate({
    apiKey: KEY,
    model: "gpt-image-2.6-flare",
    prompt: "a tap",
    size: "1024x1024",
    quality: "medium",
    complexity: "medium",
    outputFormat: "webp",
    fetchImpl,
  });
  const [call] = fetchImpl.calls;
  assert.equal(call.url, `${OPENAI_API_BASE}/images/generations`);
  assert.equal(call.method, "POST");
  assert.equal(call.headers.Authorization, `Bearer ${KEY}`);
  assert.deepEqual(call.body, {
    model: "gpt-image-2.6-flare",
    prompt: "a tap",
    n: 1,
    size: "1024x1024",
    quality: "medium",
    complexity: "medium",
    output_format: "webp",
    output_compression: 90,
    moderation: "auto",
  });
  assert.ok(result.buffer.equals(image));
  assert.equal(result.mimeType, "image/webp");
  assert.deepEqual(result.usage, USAGE);
});

test("edit sends the reference images as data URLs; none or too many is refused", async () => {
  const image = await png();
  const fetchImpl = fakeFetch(() =>
    jsonResponse(200, { data: [{ b64_json: image.toString("base64") }] }),
  );
  await openaiEdit({
    apiKey: KEY,
    model: "gpt-image-2.6-flare",
    prompt: "put this softener in a bright utility room",
    references: [{ buffer: image, mimeType: "image/png" }],
    fetchImpl,
  });
  const [call] = fetchImpl.calls;
  assert.equal(call.url, `${OPENAI_API_BASE}/images/edits`);
  assert.equal(call.body.images.length, 1);
  assert.match(call.body.images[0].image_url, /^data:image\/png;base64,/);
  assert.throws(
    () => openaiEdit({ apiKey: KEY, model: "m", prompt: "p", references: [] }),
    (e) => e.code === "BAD_REQUEST",
  );
});

test("errors say whether OpenAI may have billed, and only a rate limit may be retried", () => {
  const cases = [
    [401, {}, "AUTH", false, "no"],
    [
      403,
      { message: "Your organization must be verified" },
      "ORG_VERIFICATION_REQUIRED",
      false,
      "no",
    ],
    [403, { message: "no access" }, "MODEL_ACCESS", false, "no"],
    [404, {}, "MODEL_NOT_FOUND", false, "no"],
    [
      429,
      { code: "insufficient_quota", message: "quota" },
      "QUOTA_EXCEEDED",
      false,
      "no",
    ],
    [429, { message: "Rate limit reached" }, "RATE_LIMITED", true, "no"],
    [
      400,
      { code: "moderation_blocked", stage: "input" },
      "MODERATION_BLOCKED",
      false,
      "no",
    ],
    [
      400,
      { code: "moderation_blocked", stage: "output" },
      "MODERATION_BLOCKED",
      false,
      "maybe",
    ],
    [400, { message: "bad size" }, "BAD_REQUEST", false, "no"],
    [500, {}, "PROVIDER_ERROR", false, "no"],
  ];
  for (const [status, body, code, retryable, billed] of cases) {
    const error = classifyResponse(status, body);
    assert.equal(error.code, code, `${status} ${JSON.stringify(body)}`);
    assert.equal(error.retryable, retryable, code);
    assert.equal(error.billed, billed, code);
  }
});

test("a timeout after sending is UNCERTAIN (maybe billed); an unreachable host is not", async () => {
  const hang = (url, opts) =>
    new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  await assert.rejects(
    openaiGenerate({
      apiKey: KEY,
      model: "gpt-image-2.6-flare",
      prompt: "p",
      fetchImpl: hang,
      timeoutMs: 20,
    }),
    (e) => e.code === "UNCERTAIN" && e.billed === "maybe" && !e.retryable,
  );
  const down = async () => {
    throw Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ENOTFOUND" },
    });
  };
  await assert.rejects(
    openaiGenerate({ apiKey: KEY, model: "m", prompt: "p", fetchImpl: down }),
    (e) => e.code === "NETWORK" && e.billed === "no",
  );
});

test("the error message never contains the API key", async () => {
  const fetchImpl = fakeFetch(() =>
    jsonResponse(401, { error: { message: "Incorrect API key provided" } }),
  );
  await assert.rejects(
    openaiGenerate({ apiKey: KEY, model: "m", prompt: "p", fetchImpl }),
    (e) => e.code === "AUTH" && !e.message.includes(KEY),
  );
});

test("provider Test: no key, model available, model not available; never makes an image", async () => {
  assert.equal(PROVIDER_TESTS.openai, testOpenAI);
  const settings = settingsWith();
  const noKey = await testOpenAI({
    getSecret: async () => null,
    getContentSettings: async () => settings,
  });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.detail.code, "NOT_CONFIGURED");

  const ok = fakeFetch(() => jsonResponse(200, { id: "gpt-image-2.6-flare" }));
  const good = await testOpenAI({
    getSecret: async () => KEY,
    getContentSettings: async () => settings,
    fetchImpl: ok,
  });
  assert.equal(good.ok, true);
  assert.equal(
    ok.calls[0].url,
    `${OPENAI_API_BASE}/models/gpt-image-2.6-flare`,
  );
  assert.equal(ok.calls[0].method, "GET");
  assert.ok(!good.message.includes(KEY));

  const missing = await testOpenAI({
    getSecret: async () => KEY,
    getContentSettings: async () => settings,
    fetchImpl: fakeFetch(() =>
      jsonResponse(404, { error: { message: "nope" } }),
    ),
  });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /organization verification/);
});

// --- settings ----------------------------------------------------------------

test("settings: OpenAI images default to off with a $48 cap, $5 warning and 10 a day", () => {
  const settings = settingsWith();
  const gen = settings.imageGeneration;
  assert.equal(gen.provider, "openai");
  assert.equal(gen.openai.enabled, false);
  assert.equal(gen.openai.model, "gpt-image-2.6-flare");
  assert.equal(gen.openai.premiumModel, "gpt-image-2.6-sunburst");
  assert.equal(gen.openai.premiumEnabled, false);
  assert.equal(gen.openai.quality, "medium");
  assert.equal(gen.openai.complexity, "medium");
  assert.equal(gen.openai.outputFormat, "webp");
  assert.equal(gen.geminiImagesEnabled, false);
  assert.deepEqual(gen.budget, {
    totalUsd: 50,
    capUsd: 48,
    warnBelowUsd: 5,
    dailyLimit: 10,
  });
  // The older stored value still loads.
  assert.equal(
    settingsWith({ instagram: { imageSource: "gemini_photo" } }).instagram
      .imageSource,
    "photo",
  );
  assert.throws(
    () => settingsWith({ imageGeneration: { budget: { capUsd: 60 } } }),
    (e) => Boolean(e.details["imageGeneration.budget.capUsd"]),
  );
  assert.throws(
    () =>
      settingsWith({ imageGeneration: { openai: { model: "gpt-image-1" } } }),
    (e) => Boolean(e.details["imageGeneration.openai.model"]),
  );
  // The key lives in aqua-env, encrypted, like the other provider keys.
  assert.equal(SECRETS.openai_api_key.envKey, "CONTENT_OPENAI_API_KEY");
  assert.equal(SECRETS.openai_api_key.secret, true);
  assert.notEqual(SECRETS.openai_api_key.validate("not-a-key"), true);
  assert.equal(SECRETS.openai_api_key.validate(KEY), true);
});

// --- image service: ledger, budget, idempotency ---------------------------

const makeService = async ({
  settings = settingsWith(ON),
  key = KEY,
  provider,
  store = createMemoryImageStore(),
} = {}) => {
  const image = await png();
  const calls = [];
  const generate =
    provider ||
    (async (request) => {
      calls.push(request);
      return {
        buffer: image,
        mimeType: "image/webp",
        provider: "openai",
        model: request.model,
        usage: USAGE,
      };
    });
  const uploader = fakeUploader();
  const service = createImageService({
    getSettings: async () => settings,
    getSecret: async (name) => (name === "openai_api_key" ? key : null),
    store,
    uploader,
    download: async () => image,
    providers: { generate, edit: generate },
    log: quietLog,
  });
  return { service, calls, uploader, store, image };
};

test("missing key or switched off: PENDING_CONFIGURATION, nothing sent or reserved", async () => {
  const off = await makeService({ settings: settingsWith() });
  await assert.rejects(
    off.service.generate({ key: "a", prompt: "p" }),
    (e) => e.code === "PENDING_CONFIGURATION" && e.retryable === false,
  );
  const noKey = await makeService({ key: null });
  await assert.rejects(
    noKey.service.generate({ key: "a", prompt: "p" }),
    /API key is not set/,
  );
  assert.equal(off.calls.length + noKey.calls.length, 0);
  const status = await noKey.service.validateConfig();
  assert.equal(status.ready, false);
  assert.ok(status.problems.includes("OpenAI API key is not set"));
  assert.equal(status.approvalRequired, true);
  assert.equal(status.autoPublish, false);
});

test("one paid request per key: stored, costed from usage, reused on the next call", async () => {
  const { service, calls, uploader } = await makeService();
  const first = await service.generate({
    key: "2026-12-10:morning:image:openai",
    prompt: "a tap",
    purpose: "blog_banner",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "gpt-image-2.6-flare");
  assert.equal(first.reused, false);
  assert.equal(first.costUsd, 0.03228);
  assert.match(
    uploader.uploads[0].publicId,
    /^aquakart\/content\/ai\/[0-9a-f]{32}$/,
  );
  const again = await service.generate({
    key: "2026-12-10:morning:image:openai",
    prompt: "a tap",
  });
  assert.equal(calls.length, 1, "no second paid request");
  assert.equal(again.reused, true);
  assert.equal(again.url, first.url);
  const job = await service.getJob("2026-12-10:morning:image:openai");
  assert.equal(job.status, "succeeded");
  assert.equal(job.costSource, "usage");
  const budget = await service.budget();
  assert.equal(budget.spentUsd, 0.03228);
  assert.equal(budget.reservedUsd, 0);
  assert.equal(budget.dayCount, 1);
});

test("an uncertain outcome is charged at the estimate and blocks a repeat until resolved", async () => {
  let fail = true;
  const image = await png();
  const provider = async (request) => {
    if (fail)
      throw Object.assign(new Error("timed out"), {
        code: "UNCERTAIN",
        billed: "maybe",
      });
    return {
      buffer: image,
      mimeType: "image/webp",
      model: request.model,
      usage: USAGE,
    };
  };
  const { service } = await makeService({ provider });
  await assert.rejects(
    service.generate({ key: "k1", prompt: "p" }),
    (e) => e.code === "UNCERTAIN_OUTCOME" && e.retryable === false,
  );
  const job = await service.getJob("k1");
  assert.equal(job.status, "uncertain");
  assert.equal(job.costSource, "estimate");
  assert.ok((await service.budget()).spentUsd > 0, "counted as spent");
  fail = false;
  await assert.rejects(
    service.generate({ key: "k1", prompt: "p" }),
    (e) => e.code === "UNCERTAIN_OUTCOME",
  );
  await service.resolve("k1", { by: "staff" });
  const done = await service.generate({ key: "k1", prompt: "p" });
  assert.equal(done.reused, false);
  assert.equal((await service.listUsage()).length, 2, "history kept");
});

test("not billed failures free the reservation; a rate limit may be retried, others not", async () => {
  let error = Object.assign(new Error("slow down"), {
    code: "RATE_LIMITED",
    retryable: true,
    billed: "no",
  });
  const image = await png();
  const provider = async (request) => {
    if (error) throw error;
    return {
      buffer: image,
      mimeType: "image/webp",
      model: request.model,
      usage: USAGE,
    };
  };
  const { service } = await makeService({ provider });
  await assert.rejects(
    service.generate({ key: "k2", prompt: "p" }),
    (e) => e.code === "RATE_LIMITED" && e.retryable === true,
  );
  let budget = await service.budget();
  assert.equal(budget.spentUsd, 0);
  assert.equal(budget.reservedUsd, 0);
  error = Object.assign(new Error("Incorrect key"), {
    code: "AUTH",
    billed: "no",
  });
  await assert.rejects(
    service.generate({ key: "k2", prompt: "p" }),
    (e) => e.code === "AUTH" && e.retryable === false,
  );
  error = null;
  await service.generate({ key: "k2", prompt: "p" });
  budget = await service.budget();
  assert.equal(budget.spentUsd, 0.03228);
});

test("the cap and the daily limit stop paid requests before anything is sent", async () => {
  const capped = await makeService({
    settings: settingsWith({
      imageGeneration: {
        openai: { enabled: true },
        budget: { capUsd: 0.01, warnBelowUsd: 0 },
      },
    }),
  });
  await assert.rejects(
    capped.service.generate({ key: "c", prompt: "p" }),
    (e) => e.code === "BUDGET_EXHAUSTED" && e.retryable === false,
  );
  assert.equal(capped.calls.length, 0);
  assert.equal((await capped.service.getJob("c")).status, "refused");

  const daily = await makeService({
    settings: settingsWith({
      imageGeneration: { openai: { enabled: true }, budget: { dailyLimit: 2 } },
    }),
  });
  await daily.service.generate({ key: "d1", prompt: "p" });
  await daily.service.generate({ key: "d2", prompt: "p" });
  await assert.rejects(
    daily.service.generate({ key: "d3", prompt: "p" }),
    (e) => e.code === "DAILY_LIMIT",
  );
  assert.equal(daily.calls.length, 2);
});

test("concurrent requests cannot pass the cap together", async () => {
  const one = estimateImageCost({
    model: "gpt-image-2.6-flare",
    quality: "medium",
    promptChars: 1,
  }).usd;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const image = await png();
  let sent = 0;
  const provider = async (request) => {
    sent += 1;
    await gate;
    return {
      buffer: image,
      mimeType: "image/webp",
      model: request.model,
      usage: null,
    };
  };
  const { service } = await makeService({
    provider,
    settings: settingsWith({
      imageGeneration: {
        openai: { enabled: true },
        budget: { capUsd: one * 2.5, warnBelowUsd: 0 },
      },
    }),
  });
  const runs = ["a", "b", "c", "d", "e"].map((key) =>
    service.generate({ key, prompt: "p" }),
  );
  const settled = Promise.allSettled(runs);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await settled;
  assert.equal(sent, 2);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
  assert.ok(
    results
      .filter((r) => r.status === "rejected")
      .every((r) => r.reason.code === "BUDGET_EXHAUSTED"),
  );
  // No usage in the answer: the estimate is charged.
  assert.ok((await service.budget()).spentUsd <= one * 2.5);
});

test("premium is used only when asked for and switched on; never as a fallback", async () => {
  const { service, calls } = await makeService();
  await assert.rejects(
    service.generate({ key: "p1", prompt: "p", premium: true }),
    (e) => e.code === "PREMIUM_DISABLED",
  );
  assert.equal(calls.length, 0);
  const premium = await makeService({
    settings: settingsWith({
      imageGeneration: { openai: { enabled: true, premiumEnabled: true } },
    }),
  });
  await premium.service.generate({ key: "p2", prompt: "p", premium: true });
  assert.equal(premium.calls[0].model, "gpt-image-2.6-sunburst");
  assert.equal(
    (await premium.service.estimate({ prompt: "p" })).model,
    "gpt-image-2.6-flare",
  );
});

// --- formats -----------------------------------------------------------------

test("exact Instagram and banner sizes are cut locally and fit the size limit", async () => {
  const source = await png("#1d3557", 1024);
  for (const name of [
    "square",
    "portrait",
    "story",
    "reel_cover",
    "blog_banner",
  ]) {
    const out = await fitToFormat(source, name, { maxBytes: 1024 * 1024 });
    const meta = await sharp(out.buffer).metadata();
    assert.equal(meta.width, IMAGE_FORMATS[name].width, name);
    assert.equal(meta.height, IMAGE_FORMATS[name].height, name);
    assert.equal(meta.format, "webp");
    assert.ok(out.fits);
  }
  const jpeg = await toPublishingJpeg(source, "portrait");
  assert.equal((await sharp(jpeg.buffer).metadata()).format, "jpeg");
});

// --- pipeline ----------------------------------------------------------------

const WRITTEN = {
  write: { banner: { scene: "a family at a kitchen RO tap" } },
};

test("blog banner: GPT Image makes the artwork when switched on", async () => {
  const { service, calls } = await makeService();
  const uploader = fakeUploader();
  const result = await imageStage({
    job: { key: "2026-12-10:morning" },
    outputs: WRITTEN,
    settings: settingsWith({
      ...ON,
      images: { mode: "illustration" },
    }),
    deps: { imageService: service, uploader, images: {} },
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /cream and deep navy/);
  assert.match(calls[0].prompt, /no logos/);
  assert.equal(result.output.provider, "openai");
  assert.equal(result.output.model, "gpt-image-2.6-flare");
  assert.equal(result.output.generationKey, "2026-12-10:morning:image:openai");
  assert.equal(result.output.costUsd, 0.03228);
});

test("blog banner: an OpenAI failure goes to the free SVG path, not to another paid provider", async () => {
  const provider = async () => {
    throw Object.assign(new Error("quota"), { code: "QUOTA_EXCEEDED" });
  };
  const { service } = await makeService({ provider });
  const tried = [];
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#0ea5c6"/></svg>';
  const result = await imageStage({
    job: { key: "k" },
    outputs: WRITTEN,
    settings: settingsWith({ ...ON, images: { mode: "illustration" } }),
    deps: {
      imageService: service,
      uploader: fakeUploader(),
      images: {
        cloudflare: async () => {
          tried.push("cloudflare");
          throw new Error("should not be called");
        },
      },
      claudeJson: async () => ({ data: { svg }, model: "claude-haiku-5-5" }),
    },
  });
  assert.deepEqual(tried, []);
  assert.equal(result.output.provider, "svg");
  assert.equal(result.output.tried[0].provider, "openai");
  assert.equal(result.output.tried[0].code, "QUOTA_EXCEEDED");
});

test("blog banner: with OpenAI off nothing changes and Gemini images stay off", async () => {
  const called = [];
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#0ea5c6"/></svg>';
  const result = await imageStage({
    job: { key: "k" },
    outputs: WRITTEN,
    settings: settingsWith({
      images: { mode: "illustration", providerOrder: ["gemini"] },
    }),
    deps: {
      uploader: fakeUploader(),
      images: {
        gemini: async () => {
          called.push("gemini");
          throw new Error("off");
        },
      },
      claudeJson: async () => ({ data: { svg }, model: "claude-haiku-5-5" }),
    },
  });
  assert.deepEqual(called, []);
  assert.equal(result.output.provider, "svg");
});

const PLAN = {
  photo: true,
  illustrationUrl: "https://res.cloudinary.com/demo/raw.png",
  illustrationProvider: "svg",
};

test("Instagram photo: OpenAI makes it once per job; a retried stage reuses the ledger", async () => {
  const { service, calls } = await makeService();
  const settings = settingsWith(ON);
  const run = () =>
    squareImageStage({
      job: { key: "2026-12-10:morning:ig", attempts: 0 },
      outputs: { plan: PLAN, write: { scene: "limescale on a chrome tap" } },
      settings,
      deps: { imageService: service, uploader: fakeUploader() },
    });
  const first = (await run()).output;
  assert.equal(first.kind, "photo");
  assert.equal(first.provider, "openai");
  assert.equal(first.generationKey, "2026-12-10:morning:ig:image:v0");
  assert.match(calls[0].prompt, /Photo-realistic/);
  const second = (await run()).output;
  assert.equal(calls.length, 1);
  assert.equal(second.fromLedger, true);
  assert.equal(second.url, first.url);
});

test("Instagram photo pending configuration: the square uses the blog illustration; a festival waits", async () => {
  const settings = settingsWith();
  assert.equal(photoProviderFor(settings, "instagram"), null);
  const square = await squareImageStage({
    job: { key: "j", attempts: 0 },
    outputs: { plan: PLAN, write: { scene: "a tap" } },
    settings,
    deps: {},
  });
  assert.equal(square.output.kind, "illustration");
  assert.match(square.output.fallback, /pending configuration/);
  await assert.rejects(
    festivalImageStage({
      job: { key: "2026-12-25:fest-christmas" },
      outputs: { write: { scene: "a family" } },
      settings,
      deps: {},
    }),
    (e) => e.code === "PENDING_CONFIGURATION" && e.retryable === false,
  );
  // Gemini only when chosen and switched on.
  assert.equal(
    photoProviderFor(
      settingsWith({
        imageGeneration: { provider: "gemini", geminiImagesEnabled: true },
      }),
      "instagram",
    ),
    "gemini",
  );
});

test("Mongo budget: the reservation is one conditional pipeline update on the cap and the day count", async () => {
  const calls = [];
  const Budget = {
    updateOne: async (...args) => calls.push(["updateOne", ...args]),
    findById: () => ({
      lean: async () => ({
        spentUsd: 47.99,
        reservedUsd: 0,
        day: "2026-12-10",
        dayCount: 3,
      }),
    }),
    collection: {
      findOneAndUpdate: async (...args) => {
        calls.push(["findOneAndUpdate", ...args]);
        return null; // condition not met
      },
    },
  };
  const { createMongoImageStore } =
    await import("../src/content/images/store.js");
  const store = createMongoImageStore({ Budget, Generation: {} });
  const result = await store.reserve({
    provider: "openai",
    usd: 0.05,
    capUsd: 48,
    dailyLimit: 10,
    day: "2026-12-10",
  });
  assert.deepEqual(result.ok, false);
  assert.equal(result.reason, "BUDGET_EXHAUSTED");
  const [, filter, update, options] = calls.find(
    (c) => c[0] === "findOneAndUpdate",
  );
  assert.equal(filter._id, "openai");
  const [cap, daily] = filter.$expr.$and;
  assert.deepEqual(cap, {
    $lte: [{ $add: ["$spentUsd", "$reservedUsd", 0.05] }, 48],
  });
  assert.deepEqual(daily.$or[1], { $lt: ["$dayCount", 10] });
  assert.ok(Array.isArray(update), "pipeline update");
  assert.deepEqual(update[0].$set.reservedUsd, {
    $add: ["$reservedUsd", 0.05],
  });
  assert.equal(options.returnDocument, "after");
});

// --- CRM endpoints -----------------------------------------------------------

const fakeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

test("CRM: image status never includes the key; resolve and reconcile are audited", async () => {
  const { createContentAutomationController } =
    await import("../src/controllers/crm/contentAutomation.js");
  let fail = true;
  const image = await png();
  const { service } = await makeService({
    provider: async (request) => {
      if (fail)
        throw Object.assign(new Error("timed out"), {
          code: "UNCERTAIN",
          billed: "maybe",
        });
      return {
        buffer: image,
        mimeType: "image/webp",
        model: request.model,
        usage: USAGE,
      };
    },
  });
  await assert.rejects(service.generate({ key: "k9", prompt: "p" }));
  fail = false;
  const audits = [];
  const controller = createContentAutomationController({
    settings: {},
    tests: {},
    images: service,
    audit: async (entry) => audits.push(entry),
  });

  const status = fakeRes();
  await controller.imageStatus({ query: {} }, status);
  assert.equal(status.statusCode, 200);
  assert.equal(status.body.data.usage[0].status, "uncertain");
  assert.equal(status.body.data.budget.capUsd, 48);
  assert.ok(!JSON.stringify(status.body).includes(KEY));

  const estimate = fakeRes();
  await controller.imageEstimate(
    { query: { size: "1536x1024", quality: "high" } },
    estimate,
  );
  assert.equal(estimate.body.data.model, "gpt-image-2.6-flare");
  assert.ok(estimate.body.data.usd > 0);
  const badEstimate = fakeRes();
  await controller.imageEstimate({ query: { size: "999x999" } }, badEstimate);
  assert.equal(badEstimate.statusCode, 400);

  const resolved = fakeRes();
  await controller.resolveImage(
    { params: { key: "k9" }, user: { name: "Staff" } },
    resolved,
  );
  assert.equal(resolved.body.data.status, "abandoned");
  const again = fakeRes();
  await controller.resolveImage({ params: { key: "k9" }, user: {} }, again);
  assert.equal(again.statusCode, 409);

  const bad = fakeRes();
  await controller.reconcileImages({ body: { spentUsd: "lots" } }, bad);
  assert.equal(bad.statusCode, 400);
  const ok = fakeRes();
  await controller.reconcileImages(
    {
      body: { spentUsd: 1.25, note: "OpenAI usage page" },
      user: { name: "Staff" },
    },
    ok,
  );
  assert.equal(ok.body.data.spentUsd, 1.25);
  assert.deepEqual(
    audits.map((a) => a.action),
    ["content.image.resolve", "content.image.reconcile"],
  );
});
