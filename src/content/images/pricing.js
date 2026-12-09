// Cost estimates for OpenAI image generation (GPT Image 2.6).
//
// Rates are the official per-token prices from the model pages
// (developers.openai.com/api/docs/models/gpt-image-2.6-flare and -sunburst,
// checked 2026-12-09; both models list the same prices), in USD per 1M tokens.
//
// OpenAI publishes no per-image table for 2.6, so the estimate before a
// request uses image-output token counts per quality for a 1024x1024 picture
// (the published GPT Image figures), scaled by the pixel count and multiplied
// by a safety factor. After the request the real `usage` in the response
// replaces the estimate (costFromUsage). These are application-side numbers,
// never the OpenAI account balance.

export const OPENAI_IMAGE_MODELS = Object.freeze({
  "gpt-image-2.6-flare": Object.freeze({
    label: "GPT Image 2.6 Flare",
    textInput: 5,
    imageInput: 8,
    imageOutput: 30,
  }),
  "gpt-image-2.6-sunburst": Object.freeze({
    label: "GPT Image 2.6 Sunburst",
    textInput: 5,
    imageInput: 8,
    imageOutput: 30,
  }),
});

export const OPENAI_MODEL_IDS = Object.keys(OPENAI_IMAGE_MODELS);
export const QUALITIES = Object.freeze(["low", "medium", "high"]);
export const COMPLEXITIES = Object.freeze(["low", "medium", "high"]);
// Sizes every GPT Image model accepts; exact social sizes are made locally
// (formats.js) from the nearest of these.
export const PROVIDER_SIZES = Object.freeze([
  "1024x1024",
  "1536x1024",
  "1024x1536",
]);

const BASE_PIXELS = 1024 * 1024;
const OUTPUT_TOKENS_1024 = Object.freeze({
  low: 272,
  medium: 1056,
  high: 4160,
});
// Allowance for reference images sent to /images/edits (per 1024x1024).
const REFERENCE_TOKENS_1024 = 1600;
export const ESTIMATE_SAFETY = 1.5;

const perToken = (usdPerMillion) => usdPerMillion / 1_000_000;
const round = (usd) => Math.round(usd * 1_000_000) / 1_000_000;

const pixelsOf = (size) => {
  const match = /^(\d+)x(\d+)$/.exec(String(size || ""));
  return match ? Number(match[1]) * Number(match[2]) : BASE_PIXELS;
};

export const ratesFor = (model) => {
  const rates = OPENAI_IMAGE_MODELS[model];
  if (!rates) throw new Error(`No price list for "${model}"`);
  return rates;
};

// Upper-bound estimate for one request, before it is sent.
export const estimateImageCost = ({
  model,
  quality = "medium",
  size = "1024x1024",
  n = 1,
  promptChars = 0,
  references = [],
}) => {
  const rates = ratesFor(model);
  const scale = pixelsOf(size) / BASE_PIXELS;
  const outputTokens = Math.ceil(
    (OUTPUT_TOKENS_1024[quality] ?? OUTPUT_TOKENS_1024.high) * scale * n,
  );
  const textTokens = Math.ceil(promptChars / 3) + 50;
  const imageTokens = references.reduce(
    (sum, ref) =>
      sum +
      Math.ceil(
        REFERENCE_TOKENS_1024 *
          (ref?.width && ref?.height
            ? (ref.width * ref.height) / BASE_PIXELS
            : 1),
      ),
    0,
  );
  const usd =
    (textTokens * perToken(rates.textInput) +
      imageTokens * perToken(rates.imageInput) +
      outputTokens * perToken(rates.imageOutput)) *
    ESTIMATE_SAFETY;
  return {
    usd: round(usd),
    tokens: { text: textTokens, imageInput: imageTokens, output: outputTokens },
    safety: ESTIMATE_SAFETY,
  };
};

// Cost from the `usage` object OpenAI returns. Input tokens without a
// breakdown count at the (higher) image rate and every output token at the
// image-output rate, so the figure is never below the real charge.
export const costFromUsage = (model, usage) => {
  if (!usage || typeof usage !== "object") return null;
  const rates = ratesFor(model);
  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const details = usage.input_tokens_details;
  let text = 0;
  let image = input;
  if (details && typeof details === "object") {
    text = Number(details.text_tokens) || 0;
    image = Number(details.image_tokens) || 0;
    if (text + image < input) image += input - text - image;
  }
  return round(
    text * perToken(rates.textInput) +
      image * perToken(rates.imageInput) +
      output * perToken(rates.imageOutput),
  );
};
