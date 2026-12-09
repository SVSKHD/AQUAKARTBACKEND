import { LIMITS, TimeoutError, fetchWithTimeout } from "../lib/timeout.js";
import { ProviderError, clip, testResult } from "./result.js";

// OpenAI Image API (GPT Image 2.6) for image generation and editing only.
// Claude still writes every text; nothing else is sent to OpenAI.
//   POST /v1/images/generations  (JSON)
//   POST /v1/images/edits        (JSON, reference images as data URLs)
// GPT Image models always answer with base64 (data[].b64_json) and a
// `usage` token count. The key is the CONTENT_OPENAI_API_KEY entry in
// aqua-env (CRM → Blog Automation → Providers & keys); it is only ever put in
// the Authorization header, never in a message, log line or metadata.
//
// Every error says whether OpenAI may have charged for the request
// (`billed`: "no" | "maybe"). The caller never retries a "maybe" by itself:
// a timeout after the request left can still produce (and bill) an image.

export const OPENAI_API_BASE = "https://api.openai.com/v1";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_REFERENCES = 16;
const NOT_SENT = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ERR_INVALID_URL",
]);

export class OpenAIImageError extends ProviderError {
  constructor(message, { status, code, retryable, billed = "no" } = {}) {
    super("openai", message, { status, code, retryable });
    this.billed = billed;
  }
}

const parseError = async (response) => {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return { message: "", code: null, type: null };
  }
  try {
    const error = JSON.parse(text)?.error || {};
    return {
      message: error.message || text,
      code: error.code || null,
      type: error.type || null,
      stage: error.moderation_stage || null,
    };
  } catch {
    return { message: text, code: null, type: null };
  }
};

// HTTP status + error body -> OpenAIImageError.
export const classifyResponse = (status, { message, code, type, stage }) => {
  const text = clip(message || `HTTP ${status}`);
  const lower = `${code || ""} ${type || ""} ${message || ""}`.toLowerCase();
  const make = (errorCode, retryable, billed = "no", prefix = "OpenAI") =>
    new OpenAIImageError(`${prefix} ${status}: ${text}`, {
      status,
      code: errorCode,
      retryable,
      billed,
    });
  if (status === 401) return make("AUTH", false);
  if (status === 403)
    return lower.includes("verif")
      ? make("ORG_VERIFICATION_REQUIRED", false)
      : make("MODEL_ACCESS", false);
  if (status === 404) return make("MODEL_NOT_FOUND", false);
  if (status === 429)
    return /quota|billing|credit|insufficient/.test(lower)
      ? make("QUOTA_EXCEEDED", false)
      : make("RATE_LIMITED", true);
  if (status === 400 && /moderation|safety/.test(lower))
    // Blocked on the output: the image was made, so it may be billed.
    return make(
      "MODERATION_BLOCKED",
      false,
      stage === "output" || stage === "unknown" ? "maybe" : "no",
    );
  if (status === 400 && /verif/.test(lower))
    return make("ORG_VERIFICATION_REQUIRED", false);
  if (status >= 400 && status < 500) return make("BAD_REQUEST", false);
  // 5xx: not billed, but never retried automatically either.
  return make("PROVIDER_ERROR", false);
};

const decode = (json) => {
  const b64 = json?.data?.[0]?.b64_json;
  if (typeof b64 !== "string" || !b64)
    throw new OpenAIImageError("OpenAI answered without an image", {
      code: "NO_IMAGE",
      retryable: false,
      billed: "maybe",
    });
  const buffer = Buffer.from(b64, "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES)
    throw new OpenAIImageError("OpenAI image is empty or too large", {
      code: "NO_IMAGE",
      retryable: false,
      billed: "maybe",
    });
  return buffer;
};

const MIME = { png: "image/png", webp: "image/webp", jpeg: "image/jpeg" };

const post = async ({ apiKey, path, body, signal, fetchImpl, timeoutMs }) => {
  let response;
  try {
    response = await fetchWithTimeout(
      `${OPENAI_API_BASE}${path}`,
      {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
      `OpenAI ${body.model}`,
      { fetchImpl },
    );
  } catch (error) {
    const cause = error?.cause?.code || error?.code;
    if (NOT_SENT.has(cause))
      throw new OpenAIImageError(`Could not reach OpenAI (${cause})`, {
        code: "NETWORK",
        retryable: true,
        billed: "no",
      });
    // Timed out or cut off after the request left: OpenAI may still have
    // made (and billed) the image.
    throw new OpenAIImageError(
      error instanceof TimeoutError
        ? `${error.message}; the image may still have been made and billed`
        : `OpenAI request was interrupted (${clip(error?.message || cause || "aborted")}); the outcome is unknown`,
      { code: "UNCERTAIN", retryable: false, billed: "maybe" },
    );
  }
  if (!response.ok)
    throw classifyResponse(response.status, await parseError(response));
  let json;
  try {
    json = await response.json();
  } catch {
    throw new OpenAIImageError("OpenAI answer was not valid JSON", {
      code: "UNCERTAIN",
      retryable: false,
      billed: "maybe",
    });
  }
  const buffer = decode(json);
  const format = json.output_format || body.output_format || "png";
  return {
    buffer,
    mimeType: MIME[format] || "image/png",
    provider: "openai",
    model: json.model || body.model,
    size: json.size || body.size,
    quality: json.quality || body.quality,
    usage: json.usage || null,
  };
};

const requestBody = ({
  model,
  prompt,
  size = "1024x1024",
  quality = "medium",
  complexity,
  outputFormat = "webp",
  compression = 90,
}) => ({
  model,
  prompt,
  n: 1,
  size,
  quality,
  ...(complexity ? { complexity } : {}),
  output_format: outputFormat,
  ...(outputFormat === "webp" || outputFormat === "jpeg"
    ? { output_compression: compression }
    : {}),
  moderation: "auto",
});

// One picture from text. Returns { buffer, mimeType, provider, model, usage }.
export const openaiGenerate = ({
  apiKey,
  signal,
  fetchImpl,
  timeoutMs = LIMITS.openai,
  ...options
}) =>
  post({
    apiKey,
    path: "/images/generations",
    body: requestBody(options),
    signal,
    fetchImpl,
    timeoutMs,
  });

// One picture from text plus reference images ({ buffer, mimeType }), e.g.
// a genuine product photo to keep its shape.
export const openaiEdit = ({
  apiKey,
  references = [],
  signal,
  fetchImpl,
  timeoutMs = LIMITS.openai,
  ...options
}) => {
  if (!references.length || references.length > MAX_REFERENCES)
    throw new OpenAIImageError(
      `Send 1-${MAX_REFERENCES} reference images (got ${references.length})`,
      { code: "BAD_REQUEST", retryable: false },
    );
  return post({
    apiKey,
    path: "/images/edits",
    body: {
      ...requestBody(options),
      images: references.map((ref) => ({
        image_url: `data:${ref.mimeType || "image/png"};base64,${ref.buffer.toString("base64")}`,
      })),
    },
    signal,
    fetchImpl,
    timeoutMs,
  });
};

// Provider "Test": reads the model records (free; no image is made). A
// model can be listed and still need organization verification before it
// makes images; the single-image smoke test is the real proof.
export const testOpenAI = async ({
  getSecret,
  getContentSettings,
  fetchImpl,
}) => {
  const startedAt = Date.now();
  const apiKey = await getSecret("openai_api_key");
  if (!apiKey)
    return testResult(
      "openai",
      startedAt,
      false,
      "Not configured: add the OpenAI API key first",
      { code: "NOT_CONFIGURED" },
    );
  const settings = await getContentSettings();
  const openai = settings.imageGeneration?.openai || {};
  const models = [
    ...new Set(
      [openai.model, openai.premiumEnabled ? openai.premiumModel : null].filter(
        Boolean,
      ),
    ),
  ];
  try {
    for (const model of models) {
      let response;
      try {
        response = await fetchWithTimeout(
          `${OPENAI_API_BASE}/models/${encodeURIComponent(model)}`,
          { headers: { Authorization: `Bearer ${apiKey}` } },
          LIMITS.internal,
          "OpenAI",
          { fetchImpl },
        );
      } catch (error) {
        throw new OpenAIImageError(
          `Could not reach OpenAI: ${clip(error?.message)}`,
          { code: "NETWORK" },
        );
      }
      if (!response.ok) {
        const error = classifyResponse(
          response.status,
          await parseError(response),
        );
        if (error.code === "MODEL_NOT_FOUND")
          error.message = `This key cannot use "${model}" (not found for the organization; check model access and organization verification)`;
        throw error;
      }
    }
    return testResult(
      "openai",
      startedAt,
      true,
      `OpenAI key OK (${models.join(", ")} available). No image was made; run the smoke test to make one.`,
      { model: models[0], models },
    );
  } catch (error) {
    return testResult(
      "openai",
      startedAt,
      false,
      error?.message || "Request failed",
      {
        code: error?.code || "PROVIDER_ERROR",
        ...(error?.status ? { status: error.status } : {}),
      },
    );
  }
};
