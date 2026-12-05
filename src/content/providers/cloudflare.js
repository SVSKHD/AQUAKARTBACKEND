import { LIMITS, fetchWithTimeout } from "../lib/timeout.js";
import {
  ProviderError,
  failure,
  notConfigured,
  readErrorBody,
  testResult,
} from "./result.js";

// Cloudflare Workers AI (Flux images, bge embeddings) over its REST API.
const API_BASE = "https://api.cloudflare.com/client/v4";

const credentials = async (getSecret) => ({
  accountId: await getSecret("cloudflare_account_id"),
  apiToken: await getSecret("cloudflare_api_token"),
});

// Runs a Workers AI model and returns the parsed JSON `result`.
export const runWorkersAi = async (
  { accountId, apiToken },
  model,
  input,
  { timeoutMs = LIMITS.cloudflare, fetchImpl } = {},
) => {
  const url = `${API_BASE}/accounts/${encodeURIComponent(accountId)}/ai/run/${model
    .split("/")
    .map((part) => encodeURIComponent(part).replace(/^%40/, "@"))
    .join("/")}`;
  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    },
    timeoutMs,
    `Cloudflare ${model}`,
    { fetchImpl },
  );
  if (!response.ok) {
    const message = await readErrorBody(response);
    throw new ProviderError(
      "cloudflare",
      `Cloudflare ${response.status}: ${message || response.statusText}`,
      {
        status: response.status,
        code: [401, 403].includes(response.status) ? "AUTH" : "PROVIDER_ERROR",
      },
    );
  }
  const json = await response.json();
  if (json?.success === false)
    throw new ProviderError(
      "cloudflare",
      json.errors?.map((e) => e.message).join("; ") || "Workers AI failed",
    );
  return json?.result ?? json;
};

export const embedTexts = async (getSecret, model, texts, options) => {
  const creds = await credentials(getSecret);
  if (!creds.accountId || !creds.apiToken)
    throw new ProviderError("cloudflare", "Cloudflare is not configured", {
      code: "NOT_CONFIGURED",
    });
  const result = await runWorkersAi(creds, model, { text: texts }, options);
  if (!Array.isArray(result?.data) || result.data.length !== texts.length)
    throw new ProviderError("cloudflare", "Unexpected embedding response");
  return result.data;
};

// Tiny real request: one short embedding (cheapest Workers AI call).
export const testCloudflare = async ({
  getSecret,
  getContentSettings,
  fetchImpl,
}) => {
  const startedAt = Date.now();
  const creds = await credentials(getSecret);
  const missing = [];
  if (!creds.accountId) missing.push("the Cloudflare account ID");
  if (!creds.apiToken) missing.push("the Cloudflare API token");
  if (missing.length) return notConfigured("cloudflare", startedAt, missing);
  const settings = await getContentSettings();
  const model = settings.dedupe.embeddingModel;
  try {
    const result = await runWorkersAi(
      creds,
      model,
      { text: ["water softener"] },
      {
        fetchImpl,
      },
    );
    const dims = result?.data?.[0]?.length;
    if (!dims)
      throw new ProviderError("cloudflare", "Empty embedding response");
    return testResult(
      "cloudflare",
      startedAt,
      true,
      `Workers AI OK (${model}, ${dims} dimensions)`,
      {
        model,
      },
    );
  } catch (error) {
    return failure("cloudflare", startedAt, error);
  }
};
