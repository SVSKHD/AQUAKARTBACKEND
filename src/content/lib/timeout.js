// Time limits for the content automation pipeline. Every outbound call goes
// through fetchWithTimeout (or an SDK client with the same limit) and every
// stage through withTimeout, so a hung provider can never stall a slot.

export const LIMITS = Object.freeze({
  claude: 90 * 1000,
  cloudflare: 60 * 1000,
  gemini: 90 * 1000,
  // GPT Image can take up to ~2 minutes on complex prompts.
  openai: 180 * 1000,
  internal: 30 * 1000,
  discord: 15 * 1000,
  stage: Object.freeze({
    plan: 150 * 1000,
    write: 180 * 1000,
    image: 300 * 1000,
    brand: 60 * 1000,
    validate: 30 * 1000,
    draft: 120 * 1000,
  }),
  job: 20 * 60 * 1000,
});

export class TimeoutError extends Error {
  constructor(label, ms) {
    super(`${label} timed out after ${ms} ms`);
    this.name = "TimeoutError";
    this.code = "TIMEOUT";
    this.label = label;
    this.ms = ms;
  }
}

const positiveMs = (ms) => {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0)
    throw new TypeError("Timeout must be a positive number of milliseconds");
  return value;
};

// Rejects with TimeoutError when `promise` has not settled within `ms`.
// The underlying work is not cancelled (use fetchWithTimeout for that), so
// callers must keep their writes idempotent.
export const withTimeout = (promise, ms, label = "operation") => {
  const limit = positiveMs(ms);
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(label, limit)), limit);
    }),
  ]).finally(() => clearTimeout(timer));
};

// fetch with AbortSignal.timeout; a caller's own signal still aborts it.
export const fetchWithTimeout = async (
  url,
  opts = {},
  ms = LIMITS.internal,
  label = "request",
  { fetchImpl = globalThis.fetch } = {},
) => {
  const limit = positiveMs(ms);
  const timeoutSignal = AbortSignal.timeout(limit);
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeoutSignal])
    : timeoutSignal;
  try {
    return await fetchImpl(url, { ...opts, signal });
  } catch (error) {
    if (timeoutSignal.aborted && !opts.signal?.aborted)
      throw new TimeoutError(label, limit);
    throw error;
  }
};
