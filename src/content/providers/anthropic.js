import Anthropic from "@anthropic-ai/sdk";
import { LIMITS } from "../lib/timeout.js";
import { ProviderError, failure, notConfigured, testResult } from "./result.js";

// Claude API client for content automation. The key and model come from the
// settings service (aqua-env), never from process.env; the SDK's own
// ANTHROPIC_API_KEY lookup is bypassed by always passing apiKey.

export const createAnthropicClient = (
  apiKey,
  { timeoutMs = LIMITS.claude, maxRetries = 2 } = {},
) => new Anthropic({ apiKey, timeout: timeoutMs, maxRetries });

// Maps SDK errors to short, credential-free messages (most specific first).
export const toProviderError = (error, model) => {
  if (error instanceof ProviderError) return error;
  if (error instanceof Anthropic.APIConnectionTimeoutError)
    return new ProviderError("anthropic", "Claude API timed out", {
      code: "TIMEOUT",
    });
  if (error instanceof Anthropic.AuthenticationError)
    return new ProviderError("anthropic", "Invalid Anthropic API key", {
      status: 401,
      code: "AUTH",
    });
  if (error instanceof Anthropic.PermissionDeniedError)
    return new ProviderError(
      "anthropic",
      "This API key may not use the Claude API (permission denied)",
      { status: 403, code: "AUTH" },
    );
  if (error instanceof Anthropic.NotFoundError)
    return new ProviderError("anthropic", `Model "${model}" was not found`, {
      status: 404,
      code: "MODEL_NOT_FOUND",
    });
  if (error instanceof Anthropic.RateLimitError)
    return new ProviderError("anthropic", "Claude API rate limit reached", {
      status: 429,
      code: "RATE_LIMITED",
    });
  if (error instanceof Anthropic.BadRequestError)
    return new ProviderError("anthropic", `Bad request: ${error.message}`, {
      status: 400,
      code: "BAD_REQUEST",
    });
  if (error instanceof Anthropic.APIError && error.status)
    return new ProviderError(
      "anthropic",
      `Claude API error ${error.status}: ${error.message}`,
      { status: error.status },
    );
  if (error instanceof Anthropic.APIConnectionError)
    return new ProviderError("anthropic", "Could not reach the Claude API", {
      code: "NETWORK",
    });
  return new ProviderError("anthropic", error?.message || "Claude API failed");
};

// Tiny real request: confirms the key works and the model id exists.
export const testAnthropic = async ({
  getSecret,
  clientFactory = createAnthropicClient,
}) => {
  const startedAt = Date.now();
  const apiKey = await getSecret("anthropic_api_key");
  if (!apiKey)
    return notConfigured("anthropic", startedAt, ["the Anthropic API key"]);
  const model = await getSecret("anthropic_model");
  try {
    const client = clientFactory(apiKey, { maxRetries: 0 });
    const response = await client.messages.create({
      model,
      max_tokens: 256,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "Reply with the single word OK." }],
    });
    if (response.stop_reason === "refusal")
      return testResult(
        "anthropic",
        startedAt,
        false,
        "Claude declined the test prompt",
        {
          code: "REFUSAL",
        },
      );
    return testResult(
      "anthropic",
      startedAt,
      true,
      `Claude API OK (${response.model})`,
      {
        model: response.model,
      },
    );
  } catch (error) {
    return failure("anthropic", startedAt, toProviderError(error, model));
  }
};
