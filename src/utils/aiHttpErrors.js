// HTTP status + code for AI provider failures, shared by the CRM's
// "Fill with Claude" (SEO, products) and "Create with GPT Image" endpoints.
// The CRM turns the codes into plain-language messages.

const CLAUDE_FAILURES = Object.freeze({
  NOT_CONFIGURED: [503, "CLAUDE_NOT_CONFIGURED"],
  AUTH: [503, "CLAUDE_AUTH"],
  MODEL_NOT_FOUND: [503, "CLAUDE_MODEL_NOT_FOUND"],
  RATE_LIMITED: [429, "CLAUDE_RATE_LIMITED"],
  TIMEOUT: [504, "CLAUDE_TIMEOUT"],
  REFUSAL: [502, "CLAUDE_REFUSED"],
});

const IMAGE_FAILURES = Object.freeze({
  PENDING_CONFIGURATION: [503, "IMAGES_OFF"],
  BUDGET_CAP: [429, "IMAGE_BUDGET_CAP"],
  DAILY_LIMIT: [429, "IMAGE_DAILY_LIMIT"],
  WEEKLY_LIMIT: [429, "IMAGE_WEEKLY_LIMIT"],
  MONTHLY_LIMIT: [429, "IMAGE_MONTHLY_LIMIT"],
  PREMIUM_DISABLED: [400, "IMAGE_PREMIUM_DISABLED"],
  BAD_REQUEST: [400, "IMAGE_BAD_REQUEST"],
});

// Returns { status, body } for a known AI failure, or null.
export const aiFailureResponse = (error) => {
  if (error?.statusCode)
    return {
      status: error.statusCode,
      body: { success: false, message: error.message, code: error.code },
    };
  if (error?.name === "ProviderError") {
    const [status, code] = CLAUDE_FAILURES[error.code] || [
      502,
      "CLAUDE_FAILED",
    ];
    return { status, body: { success: false, message: error.message, code } };
  }
  if (error?.name === "ImageGenerationError") {
    const [status, code] = IMAGE_FAILURES[error.code] || [
      error.retryable ? 503 : 502,
      "IMAGE_FAILED",
    ];
    return {
      status,
      body: {
        success: false,
        message: error.message,
        code,
        providerCode: error.code,
        billed: error.billed,
      },
    };
  }
  return null;
};
