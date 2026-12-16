// Error records for Instagram publishing (V3 M1): keep every sanitized
// detail Meta gives (Graph code/subcode/type/trace id, HTTP status, the
// user-facing message, the container status text and its numeric error
// code) plus the step that failed, without ever storing a token. Also the
// outcome classification used by "Try again": was anything posted?

const TOKEN_PATTERNS = [
  /access_token=[^&\s"']+/gi,
  /bearer\s+[a-z0-9._-]+/gi,
  /\bEA[A-Za-z0-9]{20,}\b/g, // Meta user/page tokens
  /\bIG[A-Za-z0-9]{30,}\b/g, // Instagram tokens
  /\bTH[A-Za-z0-9]{30,}\b/g, // Threads tokens
  /client_secret=[^&\s"']+/gi,
];

// Removes anything that looks like a credential from a text.
export const sanitizeText = (value, max = 300) => {
  let text = String(value ?? "");
  for (const pattern of TOKEN_PATTERNS)
    text = text.replace(pattern, "[redacted]");
  return text.slice(0, max);
};

// "Error: Media upload has failed with error code 2207026" -> 2207026.
export const metaErrorCodeOf = (statusText) => {
  const match = /\b(\d{6,8})\b/.exec(String(statusText || ""));
  return match ? Number(match[1]) : undefined;
};

const int = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};

// Stored error record: { code, message, at, retryable, step, httpStatus,
// graphCode, graphSubcode, graphType, fbtraceId, userMessage,
// containerStatus, metaErrorCode } (undefined fields dropped).
export const errorRecord = (error, { step, at = new Date() } = {}) => {
  const meta = error?.meta || {};
  const details =
    error?.details &&
    typeof error.details === "object" &&
    !Array.isArray(error.details)
      ? error.details
      : {};
  const containerStatus = meta.containerStatus ?? details.status;
  const record = {
    code: error?.code || "INTERNAL_ERROR",
    message: sanitizeText(error?.message || "Publishing failed"),
    at,
    retryable:
      typeof error?.retryable === "boolean" ? error.retryable : undefined,
    step: step || meta.step || undefined,
    httpStatus: int(meta.httpStatus ?? error?.httpStatus),
    graphCode: int(meta.graphCode ?? details.graphCode),
    graphSubcode: int(meta.graphSubcode ?? details.graphSubcode),
    graphType: meta.graphType ? sanitizeText(meta.graphType, 80) : undefined,
    fbtraceId: meta.fbtraceId ? sanitizeText(meta.fbtraceId, 80) : undefined,
    userMessage: meta.userMessage ? sanitizeText(meta.userMessage) : undefined,
    containerStatus: containerStatus
      ? sanitizeText(containerStatus)
      : undefined,
    metaErrorCode: int(meta.metaErrorCode ?? details.metaErrorCode),
  };
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined),
  );
};

// The view of a stored record for the CRM (ISO time, no empty fields).
export const errorView = (record) => {
  if (!record?.code) return null;
  const view = {
    code: record.code,
    message: record.message || "",
    at: record.at ? new Date(record.at).toISOString() : null,
  };
  for (const key of [
    "retryable",
    "step",
    "httpStatus",
    "graphCode",
    "graphSubcode",
    "graphType",
    "fbtraceId",
    "userMessage",
    "containerStatus",
    "metaErrorCode",
  ])
    if (record[key] !== undefined && record[key] !== null)
      view[key] = record[key];
  return view;
};

// Codes after which Meta may have published the post: never retried with a
// fresh attempt, always reconciled first.
export const UNCERTAIN_CODES = new Set([
  "PUBLISH_UNCERTAIN",
  "PUBLISH_UNVERIFIED",
  "PUBLISH_IN_PROGRESS",
  "OPERATION_IN_PROGRESS",
]);

// What a failed publish attempt means for a retry:
//   uncertain - may be live; reconcile, never publish blindly
//   failed    - Meta was asked and refused / couldn't process it
//   not_sent  - stopped before Meta was involved
export const publishOutcomeOf = (code) => {
  if (UNCERTAIN_CODES.has(code)) return "uncertain";
  if (
    /^META_/.test(code) ||
    /^CONTAINER_/.test(code) ||
    code === "INSTAGRAM_TOKEN_INVALID"
  )
    return "failed";
  return "not_sent";
};
