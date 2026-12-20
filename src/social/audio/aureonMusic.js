import { createHash } from "node:crypto";

// Client for the Aureon Music REST API (contract: Aureon's
// docs/openapi-music.json, "Aquakart backend: using Aureon Music"). Called
// from the backend only: the API key and the Cloudflare Access service
// token never reach a browser, a log line or an error message.
//
// Base URL, key, the optional Cloudflare service token and the timeout come
// from the encrypted aqua-env store (content settings secrets "aureon_*",
// edited write-only in CRM → Blog Automation → Settings → Providers).
//
// Every method throws AureonError with a stable `code`:
//   NOT_CONFIGURED, AUTH (401), FORBIDDEN (403, incl. Cloudflare Access),
//   NOT_FOUND, CONFLICT, INVALID (400/422), RATE_LIMITED (429),
//   UNAVAILABLE (5xx, 503 music_disabled, 507), TIMEOUT, NETWORK,
//   BAD_RESPONSE, OUTPUT_INVALID
// and `aureonCode` (Aureon's own detail.code) when there is one.

export const AUREON_SECRETS = Object.freeze({
  baseUrl: "aureon_music_base_url",
  apiKey: "aureon_music_api_key",
  cfClientId: "aureon_music_cf_client_id",
  cfClientSecret: "aureon_music_cf_client_secret",
  timeoutSec: "aureon_music_timeout_seconds",
});

export const DEFAULT_TIMEOUT_SEC = 30;
const MIN_TIMEOUT_SEC = 5;
const MAX_TIMEOUT_SEC = 120;
// Finished renders are short Reels; Meta's own cap is 300 MB.
export const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504, 507]);
export const TERMINAL_JOB_STATES = Object.freeze([
  "succeeded",
  "failed",
  "cancelled",
  "expired",
]);
// RenderIn.idempotency_key: 8-128 characters [A-Za-z0-9._:-].
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export class AureonError extends Error {
  constructor(code, message, { status, aureonCode, retryable } = {}) {
    super(String(message || code).slice(0, 300));
    this.name = "AureonError";
    this.code = code;
    this.status = status ?? null;
    this.aureonCode = aureonCode ?? null;
    this.retryable =
      retryable ??
      ["RATE_LIMITED", "UNAVAILABLE", "TIMEOUT", "NETWORK"].includes(code);
  }
}

const PLAIN_MESSAGES = {
  NOT_CONFIGURED:
    "Aureon Music isn't set up: add its base URL and API key under Providers",
  AUTH: "Aureon refused the API key (missing, wrong, revoked or expired)",
  FORBIDDEN:
    "Aureon or Cloudflare Access refused the request (missing scope or service token)",
  RATE_LIMITED: "Aureon is busy (rate limit or full queue); try again shortly",
  UNAVAILABLE: "Aureon Music is unavailable right now",
  TIMEOUT: "Aureon Music didn't answer in time",
  NETWORK: "Aureon Music couldn't be reached",
};

export const aureonErrorText = (error) =>
  error?.name === "AureonError" ? error.message : PLAIN_MESSAGES.NETWORK;

export const normalizeBaseUrl = (value) => {
  const text = String(value || "").trim();
  if (!text) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
};

export const timeoutOf = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_SEC;
  return Math.min(MAX_TIMEOUT_SEC, Math.max(MIN_TIMEOUT_SEC, n));
};

const codeForStatus = (status) => {
  if (status === 401) return "AUTH";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 429) return "RATE_LIMITED";
  if (status === 400 || status === 413 || status === 415 || status === 422)
    return "INVALID";
  if (status >= 500) return "UNAVAILABLE";
  return "BAD_RESPONSE";
};

// Aureon errors are { detail: { code, message } } or FastAPI's validation
// list { detail: [...] }. A Cloudflare Access refusal is an HTML page.
const readError = async (response) => {
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text);
    const detail = json?.detail;
    if (Array.isArray(detail))
      return {
        aureonCode: "validation_error",
        message: detail
          .slice(0, 3)
          .map((d) => `${(d?.loc || []).slice(1).join(".")}: ${d?.msg}`)
          .join("; "),
      };
    if (detail && typeof detail === "object")
      return {
        aureonCode: detail.code || null,
        message: detail.message || detail.code || "",
      };
    return { aureonCode: null, message: json?.message || "" };
  } catch {
    const html = /<html/i.test(text);
    return {
      aureonCode: html ? "cloudflare_access" : null,
      message: html
        ? "Cloudflare Access page instead of the API (check the service token)"
        : text.slice(0, 200),
    };
  }
};

const queryString = (query = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
};

export const renderKeyFor = (...parts) => {
  const raw = parts
    .map((p) => String(p ?? "").replace(/[^A-Za-z0-9._-]/g, ""))
    .filter(Boolean)
    .join(":");
  if (raw.length <= 128 && KEY_PATTERN.test(raw)) return raw;
  // Too long: keep a readable prefix and a hash of the whole.
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return `${raw.slice(0, 90)}:${digest}`;
};

export const createAureonMusic = ({
  getSecret,
  fetchImpl = (...args) => fetch(...args),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) => {
  const config = async () => {
    const [baseUrl, apiKey, cfClientId, cfClientSecret, timeoutSec] =
      await Promise.all([
        getSecret(AUREON_SECRETS.baseUrl),
        getSecret(AUREON_SECRETS.apiKey),
        getSecret(AUREON_SECRETS.cfClientId),
        getSecret(AUREON_SECRETS.cfClientSecret),
        getSecret(AUREON_SECRETS.timeoutSec),
      ]);
    return {
      baseUrl: normalizeBaseUrl(baseUrl),
      apiKey: apiKey || null,
      cf:
        cfClientId && cfClientSecret
          ? { id: cfClientId, secret: cfClientSecret }
          : null,
      timeoutMs: timeoutOf(timeoutSec) * 1000,
    };
  };

  const ready = async () => {
    const c = await config();
    if (!c.baseUrl || !c.apiKey)
      throw new AureonError("NOT_CONFIGURED", PLAIN_MESSAGES.NOT_CONFIGURED, {
        retryable: false,
      });
    return c;
  };

  const headersFor = (c, { auth = true, extra = {} } = {}) => ({
    Accept: "application/json",
    ...(auth ? { Authorization: `Bearer ${c.apiKey}` } : {}),
    ...(c.cf
      ? {
          "CF-Access-Client-Id": c.cf.id,
          "CF-Access-Client-Secret": c.cf.secret,
        }
      : {}),
    ...extra,
  });

  // One HTTP call; retries 429/5xx (Retry-After, capped) up to `retries`
  // extra times. POST /render is idempotent per key, so it may retry too.
  const send = async (
    method,
    path,
    {
      body,
      query,
      headers = {},
      retries = 0,
      raw = false,
      timeoutMs,
      url,
      auth = true,
    } = {},
  ) => {
    const c = await ready();
    const target = url || `${c.baseUrl}${path}${queryString(query)}`;
    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(target, {
          method,
          headers: headersFor(c, {
            auth,
            extra: body
              ? { "Content-Type": "application/json", ...headers }
              : headers,
          }),
          body: body ? JSON.stringify(body) : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs || c.timeoutMs),
        });
      } catch (error) {
        const timedOut =
          error?.name === "TimeoutError" || error?.name === "AbortError";
        const failure = new AureonError(
          timedOut ? "TIMEOUT" : "NETWORK",
          timedOut ? PLAIN_MESSAGES.TIMEOUT : PLAIN_MESSAGES.NETWORK,
        );
        if (attempt < retries) {
          await sleep(Math.min(8000, 1000 * 2 ** attempt));
          continue;
        }
        throw failure;
      }
      if (response.ok) {
        if (raw) return response;
        if (response.status === 204) return null;
        try {
          return await response.json();
        } catch {
          throw new AureonError(
            "BAD_RESPONSE",
            "Aureon Music sent an unreadable answer",
          );
        }
      }
      const { aureonCode, message } = await readError(response);
      const code = codeForStatus(response.status);
      if (RETRYABLE_STATUS.has(response.status) && attempt < retries) {
        const wait = Number(response.headers.get("retry-after"));
        await sleep(
          Math.min(
            15000,
            Number.isFinite(wait) && wait > 0
              ? wait * 1000
              : 1000 * 2 ** (attempt + 1),
          ),
        );
        continue;
      }
      throw new AureonError(
        code,
        `${PLAIN_MESSAGES[code] || `Aureon Music answered ${response.status}`}${message ? ` (${aureonCode ? `${aureonCode}: ` : ""}${message})` : aureonCode ? ` (${aureonCode})` : ""}`,
        {
          status: response.status,
          aureonCode,
          ...(code === "UNAVAILABLE" && aureonCode === "music_disabled"
            ? { retryable: true }
            : {}),
        },
      );
    }
  };

  const assertId = (id, field = "id") => {
    const text = String(id || "");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(text))
      throw new AureonError("INVALID", `${field} is not a valid Aureon id`, {
        retryable: false,
      });
    return text;
  };

  return {
    // Whether the base URL and key are stored (no request).
    async configured() {
      const c = await config();
      return {
        configured: Boolean(c.baseUrl && c.apiKey),
        baseUrl: c.baseUrl,
        cloudflareAccess: Boolean(c.cf),
        timeoutSec: c.timeoutMs / 1000,
      };
    },
    health: () => send("GET", "/health"),
    stats: () => send("GET", "/stats"),
    categories: () => send("GET", "/categories"),
    // query: q, category, mood, genre, instrumental, commercial_only,
    // min/max_duration_s, min/max_energy, sort, order, page, page_size.
    tracks: (query = {}) => send("GET", "/tracks", { query }),
    track: (id) => send("GET", `/tracks/${assertId(id, "trackId")}`),
    // Streams the 96 kb/s MP3 preview (HTTP Range passes through).
    preview: (id, { range } = {}) =>
      send("GET", `/tracks/${assertId(id, "trackId")}/preview`, {
        raw: true,
        headers: {
          Accept: "audio/mpeg",
          ...(range ? { Range: String(range).slice(0, 100) } : {}),
        },
      }),
    recommend: (brief) =>
      send("POST", "/recommend", { body: brief, retries: 1 }),
    render: (body) => {
      if (!KEY_PATTERN.test(body?.idempotency_key || ""))
        throw new AureonError("INVALID", "Bad idempotency key", {
          retryable: false,
        });
      return send("POST", "/render", {
        body,
        headers: { "Idempotency-Key": body.idempotency_key },
        retries: 3,
      });
    },
    job: (id) => send("GET", `/jobs/${assertId(id, "jobId")}`, { retries: 2 }),
    // Cancels a queued/running job or removes a finished job's output.
    deleteJob: (id) =>
      send("DELETE", `/jobs/${assertId(id, "jobId")}`, { retries: 1 }),
    recordUsage: (id, externalRef) =>
      send("POST", `/tracks/${assertId(id, "trackId")}/usage`, {
        body: {
          context: "selected",
          ...(externalRef ? { external_ref: externalRef } : {}),
        },
      }),

    // Downloads a finished render from its signed URL and checks its size
    // and SHA-256. The URL must be on Aureon's own origin: the API key and
    // the service token are never sent anywhere else.
    async download(output, { maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
      const c = await ready();
      if (!output?.url)
        throw new AureonError("OUTPUT_INVALID", "The render has no file", {
          retryable: false,
        });
      let url;
      try {
        url = new URL(output.url, c.baseUrl);
      } catch {
        throw new AureonError("OUTPUT_INVALID", "The render link is invalid", {
          retryable: false,
        });
      }
      if (url.origin !== new URL(c.baseUrl).origin || url.protocol !== "https:")
        throw new AureonError(
          "OUTPUT_INVALID",
          "The render link points outside Aureon; not downloaded",
          { retryable: false },
        );
      if (Number(output.size_bytes) > maxBytes)
        throw new AureonError("OUTPUT_INVALID", "The render is too large", {
          retryable: false,
        });
      const response = await send("GET", "", {
        url: url.toString(),
        raw: true,
        auth: false,
        headers: { Accept: "video/mp4" },
        timeoutMs: Math.max(c.timeoutMs, 120000),
        retries: 1,
      });
      const length = Number(response.headers.get("content-length"));
      if (Number.isFinite(length) && length > maxBytes)
        throw new AureonError("OUTPUT_INVALID", "The render is too large", {
          retryable: false,
        });
      const chunks = [];
      let total = 0;
      for await (const chunk of response.body) {
        total += chunk.length;
        if (total > maxBytes)
          throw new AureonError("OUTPUT_INVALID", "The render is too large", {
            retryable: false,
          });
        chunks.push(Buffer.from(chunk));
      }
      const buffer = Buffer.concat(chunks);
      const sha = createHash("sha256").update(buffer).digest("hex");
      if (output.sha256 && sha !== output.sha256)
        throw new AureonError(
          "OUTPUT_INVALID",
          "The downloaded render doesn't match its SHA-256",
          { retryable: true },
        );
      if (output.size_bytes && buffer.length !== Number(output.size_bytes))
        throw new AureonError(
          "OUTPUT_INVALID",
          "The downloaded render has the wrong size",
          { retryable: true },
        );
      return { buffer, sha256: sha };
    },
  };
};
