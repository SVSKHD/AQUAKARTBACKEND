import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { DEFAULT_ANTHROPIC_MODEL } from "../settings.js";
import { LIMITS } from "../lib/timeout.js";
import { createAnthropicClient, toProviderError } from "./anthropic.js";
import { ProviderError } from "./result.js";
import { repairingParser } from "./structuredRepair.js";

// Claude call that must return JSON matching a zod schema. Uses structured
// outputs (output_config.format), so the reply is valid JSON of the right
// shape; the SDK then validates it against the full zod schema (lengths,
// counts) and anything off is a retryable INVALID_OUTPUT. Small overruns
// (a short text a few characters too long, a list with extra items) are
// repaired first (structuredRepair.js) and reported in `repaired`.

export const createClaudeJson =
  ({ getSecret, clientFactory = createAnthropicClient }) =>
  async ({
    system,
    prompt,
    schema,
    maxTokens = 16000,
    effort = "medium",
    timeoutMs = LIMITS.claude,
    signal,
    // Optional pictures for Claude to look at: [{ buffer, mimeType }].
    images = [],
  }) => {
    const apiKey = await getSecret("anthropic_api_key");
    if (!apiKey)
      throw new ProviderError("anthropic", "Anthropic API key is not set", {
        code: "NOT_CONFIGURED",
      });
    const model =
      (await getSecret("anthropic_model")) || DEFAULT_ANTHROPIC_MODEL;
    const client = clientFactory(apiKey, {
      timeoutMs,
      // The pipeline runner retries the whole stage with backoff.
      maxRetries: 0,
    });

    let response;
    let repaired = [];
    const format = {
      ...zodOutputFormat(schema),
      parse: repairingParser(schema, (paths) => {
        repaired = paths;
      }),
    };
    try {
      response = await client.messages.parse(
        {
          model,
          max_tokens: maxTokens,
          system,
          messages: [
            {
              role: "user",
              content: images.length
                ? [
                    ...images.map((image) => ({
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: image.mimeType,
                        data: Buffer.from(image.buffer).toString("base64"),
                      },
                    })),
                    { type: "text", text: prompt },
                  ]
                : prompt,
            },
          ],
          output_config: { effort, format },
        },
        { signal },
      );
    } catch (error) {
      if (/structured output/i.test(error?.message || ""))
        throw new ProviderError("anthropic", error.message, {
          code: "INVALID_OUTPUT",
        });
      throw toProviderError(error, model);
    }

    if (response.stop_reason === "refusal")
      throw new ProviderError("anthropic", "Claude declined this request", {
        code: "REFUSAL",
      });
    if (response.stop_reason === "max_tokens")
      throw new ProviderError("anthropic", "Claude's reply was cut off", {
        code: "TRUNCATED",
      });
    if (!response.parsed_output)
      throw new ProviderError("anthropic", "Claude returned no JSON", {
        code: "INVALID_OUTPUT",
      });
    return {
      data: response.parsed_output,
      model,
      repaired,
      usage: {
        inputTokens: response.usage?.input_tokens ?? null,
        outputTokens: response.usage?.output_tokens ?? null,
      },
    };
  };
