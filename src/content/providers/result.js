// Common shape for provider "Test" results shown in the CRM. Messages never
// contain credential values.
const MAX_MESSAGE = 300;

export const clip = (value) => {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > MAX_MESSAGE
    ? `${text.slice(0, MAX_MESSAGE - 1)}…`
    : text;
};

export const testResult = (provider, startedAt, ok, message, detail) => ({
  provider,
  ok,
  message: clip(message),
  durationMs: Date.now() - startedAt,
  ...(detail ? { detail } : {}),
});

export const notConfigured = (provider, startedAt, labels) =>
  testResult(
    provider,
    startedAt,
    false,
    `Not configured: set ${labels.join(" and ")} first`,
    { code: "NOT_CONFIGURED" },
  );

export const failure = (provider, startedAt, error) =>
  testResult(provider, startedAt, false, error?.message || "Request failed", {
    code: error?.code || "PROVIDER_ERROR",
    ...(error?.status ? { status: error.status } : {}),
  });

export class ProviderError extends Error {
  constructor(
    provider,
    message,
    { status, code = "PROVIDER_ERROR", retryable } = {},
  ) {
    super(clip(message));
    this.name = "ProviderError";
    this.provider = provider;
    this.status = status;
    this.code = code;
    // false = retrying cannot help (missing key, bad key, unknown model);
    // the pipeline runner then fails the step at once.
    this.retryable =
      retryable ??
      !["NOT_CONFIGURED", "AUTH", "MODEL_NOT_FOUND", "BAD_REQUEST"].includes(
        code,
      );
  }
}

// Reads a provider's error body without assuming JSON.
export const readErrorBody = async (response) => {
  try {
    const text = await response.text();
    try {
      const json = JSON.parse(text);
      return (
        json?.error?.message ||
        json?.errors
          ?.map?.((e) => e?.message)
          .filter(Boolean)
          .join("; ") ||
        json?.message ||
        text
      );
    } catch {
      return text;
    }
  } catch {
    return "";
  }
};
