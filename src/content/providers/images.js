import { LIMITS, fetchWithTimeout } from "../lib/timeout.js";
import { runWorkersAi } from "./cloudflare.js";
import { GEMINI_API_BASE } from "./gemini.js";
import { ProviderError, readErrorBody } from "./result.js";

// Illustration generators for the banner. Prompts always ask for no text and
// no logo: the real logo and all text are added later by the brand stage.
// Each returns { buffer, mimeType, provider, model }.

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const decodeImage = (provider, base64) => {
  if (typeof base64 !== "string" || !base64)
    throw new ProviderError(provider, "No image in the response", {
      code: "NO_IMAGE",
    });
  const buffer = Buffer.from(base64, "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES)
    throw new ProviderError(provider, "Image is empty or too large", {
      code: "NO_IMAGE",
    });
  return buffer;
};

export const cloudflareImage = async ({
  getSecret,
  model,
  prompt,
  signal,
  fetchImpl,
}) => {
  const accountId = await getSecret("cloudflare_account_id");
  const apiToken = await getSecret("cloudflare_api_token");
  if (!accountId || !apiToken)
    throw new ProviderError("cloudflare", "Cloudflare is not configured", {
      code: "NOT_CONFIGURED",
    });
  const result = await runWorkersAi(
    { accountId, apiToken },
    model,
    { prompt, steps: 8 },
    { timeoutMs: LIMITS.cloudflare, fetchImpl: wrapSignal(fetchImpl, signal) },
  );
  return {
    buffer: decodeImage("cloudflare", result?.image),
    mimeType: "image/jpeg",
    provider: "cloudflare",
    model,
  };
};

export const geminiImage = async ({
  getSecret,
  model,
  prompt,
  signal,
  fetchImpl,
}) => {
  const apiKey = await getSecret("gemini_api_key");
  if (!apiKey)
    throw new ProviderError("gemini", "GEMINI_KEY is not set", {
      code: "NOT_CONFIGURED",
    });
  const response = await fetchWithTimeout(
    `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ["IMAGE"],
          imageConfig: { aspectRatio: "1:1" },
        },
      }),
    },
    LIMITS.gemini,
    `Gemini ${model}`,
    { fetchImpl },
  );
  if (!response.ok) {
    const message = await readErrorBody(response);
    throw new ProviderError(
      "gemini",
      `Gemini ${response.status}: ${message || response.statusText}`,
      {
        status: response.status,
        code: [401, 403].includes(response.status)
          ? "AUTH"
          : response.status === 404
            ? "MODEL_NOT_FOUND"
            : "PROVIDER_ERROR",
      },
    );
  }
  const json = await response.json();
  const part = json?.candidates?.[0]?.content?.parts?.find(
    (candidate) => candidate?.inlineData?.data,
  );
  return {
    buffer: decodeImage("gemini", part?.inlineData?.data),
    mimeType: part?.inlineData?.mimeType || "image/png",
    provider: "gemini",
    model,
  };
};

// runWorkersAi has no signal option; pass the stage signal through fetch.
const wrapSignal = (fetchImpl = globalThis.fetch, signal) =>
  signal
    ? (url, opts = {}) =>
        fetchImpl(url, {
          ...opts,
          signal: opts.signal ? AbortSignal.any([opts.signal, signal]) : signal,
        })
    : fetchImpl;
