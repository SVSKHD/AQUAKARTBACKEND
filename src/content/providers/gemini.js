import { LIMITS, fetchWithTimeout } from "../lib/timeout.js";
import {
  ProviderError,
  failure,
  notConfigured,
  readErrorBody,
  testResult,
} from "./result.js";

// Gemini, used as the illustration fallback. The key is the existing shared
// GEMINI_KEY entry in aqua-env, read through the settings service.
export const GEMINI_API_BASE =
  "https://generativelanguage.googleapis.com/v1beta";

// Tiny real request: fetch the configured image model's metadata, which
// checks the key and that the model exists without generating anything.
export const testGemini = async ({
  getSecret,
  getContentSettings,
  fetchImpl,
}) => {
  const startedAt = Date.now();
  const apiKey = await getSecret("gemini_api_key");
  if (!apiKey)
    return notConfigured("gemini", startedAt, [
      "GEMINI_KEY in Settings → Environment",
    ]);
  // The illustration model and the Instagram photo model (Nano Banana).
  const settings = await getContentSettings();
  const models = [
    ...new Set(
      [settings.images.geminiModel, settings.instagram?.photoModel].filter(
        Boolean,
      ),
    ),
  ];
  try {
    for (const model of models) {
      const response = await fetchWithTimeout(
        `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}`,
        { headers: { "x-goog-api-key": apiKey } },
        LIMITS.gemini,
        "Gemini",
        { fetchImpl },
      );
      if (!response.ok) {
        const message = await readErrorBody(response);
        throw new ProviderError(
          "gemini",
          response.status === 404
            ? `Gemini model "${model}" was not found`
            : `Gemini ${response.status}: ${message || response.statusText}`,
          {
            status: response.status,
            code: [400, 401, 403].includes(response.status)
              ? "AUTH"
              : "PROVIDER_ERROR",
          },
        );
      }
    }
    return testResult(
      "gemini",
      startedAt,
      true,
      `Gemini OK (${models.join(", ")})`,
      { model: models[0], models },
    );
  } catch (error) {
    return failure("gemini", startedAt, error);
  }
};
