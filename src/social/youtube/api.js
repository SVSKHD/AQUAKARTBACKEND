import { BlogToolError } from "../../services/mcp/errors.js";
import {
  GOOGLE_REVOKE_URL,
  GOOGLE_TOKEN_URL,
  YOUTUBE_API,
  YOUTUBE_UPLOAD_URL,
} from "./config.js";

// Google OAuth + YouTube Data API v3 over fetch (injectable for tests).
// Errors are BlogToolErrors with stable codes; Google's text is redacted
// (it can echo parameters) and no token, code or session URL is ever put in
// an error or a log line.

export const redact = (text) =>
  String(text ?? "")
    .replace(/https?:\/\/\S+/g, "[url]")
    .replace(/[A-Za-z0-9_\-./]{32,}/g, "[redacted]")
    .slice(0, 300);

const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);
const QUOTA_REASONS = new Set([
  "quotaExceeded",
  "uploadLimitExceeded",
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
]);

const fail = (code, message, { retryable = false, status, reason } = {}) =>
  Object.assign(new BlogToolError(code, message), {
    retryable,
    ...(status ? { status } : {}),
    meta: {
      ...(status ? { httpStatus: status } : {}),
      ...(reason ? { reason } : {}),
    },
  });

// A Google error response → a coded error.
const googleError = async (response, fallback) => {
  const body = await response.json().catch(() => ({}));
  const status = response.status;
  const reason =
    body?.error?.errors?.[0]?.reason ||
    (typeof body?.error === "string" ? body.error : null) ||
    null;
  const message = redact(
    body?.error?.message || body?.error_description || fallback,
  );
  if (reason === "invalid_grant")
    return fail(
      "YOUTUBE_RECONNECT_REQUIRED",
      "YouTube access was revoked or expired; connect YouTube again in the CRM",
      { status, reason },
    );
  if (QUOTA_REASONS.has(reason))
    return fail(
      "YOUTUBE_QUOTA_EXCEEDED",
      "YouTube's daily upload quota is used up; it is tried again later",
      { retryable: true, status, reason },
    );
  if (status === 401)
    return fail("YOUTUBE_AUTH_FAILED", message || "YouTube refused the token", {
      retryable: true,
      status,
      reason,
    });
  if (status === 429 || RETRYABLE_STATUS.has(status))
    return fail("YOUTUBE_UNAVAILABLE", message || "YouTube is unavailable", {
      retryable: true,
      status,
      reason,
    });
  return fail("YOUTUBE_REQUEST_FAILED", message || fallback, {
    status,
    reason,
  });
};

export const createYoutubeApi = ({
  getConfig,
  fetchImpl = globalThis.fetch,
} = {}) => {
  const call = async (url, init = {}) => {
    const timeout = getConfig().requestTimeoutMs || 30000;
    try {
      return await fetchImpl(url, {
        ...init,
        signal: init.signal || AbortSignal.timeout(timeout),
      });
    } catch {
      throw fail("YOUTUBE_UNREACHABLE", "Couldn't reach YouTube", {
        retryable: true,
      });
    }
  };

  const tokenRequest = async (params) => {
    const { clientId, clientSecret } = getConfig();
    const response = await call(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId || "",
        client_secret: clientSecret || "",
        ...params,
      }).toString(),
    });
    if (!response.ok) throw await googleError(response, "Token request failed");
    return response.json();
  };

  const authed = async (accessToken, url, init = {}) => {
    const response = await call(url, {
      ...init,
      headers: {
        ...(init.headers || {}),
        Authorization: `Bearer ${accessToken}`,
      },
    });
    return response;
  };

  return {
    exchangeCode: ({ code, redirectUri }) =>
      tokenRequest({
        code,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),

    refresh: (refreshToken) =>
      tokenRequest({
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),

    async revoke(token) {
      const response = await call(GOOGLE_REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
      });
      // 400 = already invalid: nothing left to revoke.
      return response.ok || response.status === 400;
    },

    // The channel the token belongs to (youtube.readonly).
    async myChannel(accessToken) {
      const url = new URL(`${YOUTUBE_API}/channels`);
      url.searchParams.set("part", "snippet");
      url.searchParams.set("mine", "true");
      const response = await authed(accessToken, url);
      if (!response.ok)
        throw await googleError(response, "Couldn't read the YouTube channel");
      const item = (await response.json())?.items?.[0];
      if (!item?.id)
        throw fail(
          "YOUTUBE_NO_CHANNEL",
          "This Google account has no YouTube channel",
        );
      const thumbs = item.snippet?.thumbnails || {};
      return {
        id: String(item.id),
        title: item.snippet?.title || "",
        customUrl: item.snippet?.customUrl || null,
        thumbnailUrl:
          thumbs.medium?.url || thumbs.default?.url || thumbs.high?.url || null,
      };
    },

    // Starts a resumable upload session; returns its session URL.
    async startUpload(
      accessToken,
      { metadata, bytes, mimeType = "video/mp4", notifySubscribers = true },
    ) {
      const url = new URL(YOUTUBE_UPLOAD_URL);
      url.searchParams.set("uploadType", "resumable");
      url.searchParams.set("part", "snippet,status");
      url.searchParams.set(
        "notifySubscribers",
        String(notifySubscribers !== false),
      );
      const response = await authed(accessToken, url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(bytes),
          "X-Upload-Content-Type": mimeType,
        },
        body: JSON.stringify(metadata),
      });
      if (!response.ok)
        throw await googleError(response, "YouTube refused the upload");
      const location = response.headers.get("location");
      if (!location)
        throw fail("YOUTUBE_UPLOAD_FAILED", "YouTube sent no upload session", {
          retryable: true,
        });
      return location;
    },

    // Where an upload session stands: { done, video } | { done:false, next }
    // | { expired:true }. Asking again after completion returns the video.
    async uploadStatus(accessToken, sessionUrl, bytes) {
      const response = await authed(accessToken, sessionUrl, {
        method: "PUT",
        headers: { "Content-Length": "0", "Content-Range": `bytes */${bytes}` },
      });
      if (response.status === 200 || response.status === 201)
        return { done: true, video: await response.json() };
      if (response.status === 308) {
        const range = response.headers.get("range");
        const last = range ? Number(range.split("-")[1]) : -1;
        return { done: false, next: Number.isFinite(last) ? last + 1 : 0 };
      }
      if (response.status === 404 || response.status === 410)
        return { expired: true };
      throw await googleError(response, "Couldn't check the YouTube upload");
    },

    // Sends bytes [offset, end) to the session. One request for a Reel
    // (≤ 100 MB); a 308 means YouTube wants the rest.
    async uploadBytes(accessToken, sessionUrl, buffer, offset = 0) {
      const chunk = buffer.subarray(offset);
      const response = await authed(accessToken, sessionUrl, {
        method: "PUT",
        headers: {
          "Content-Length": String(chunk.length),
          "Content-Type": "video/mp4",
          "Content-Range": `bytes ${offset}-${buffer.length - 1}/${buffer.length}`,
        },
        body: chunk,
        signal: AbortSignal.timeout(10 * 60 * 1000),
      });
      if (response.status === 200 || response.status === 201)
        return { done: true, video: await response.json() };
      if (response.status === 308) return { done: false };
      if (response.status === 404 || response.status === 410)
        return { expired: true };
      throw await googleError(response, "The YouTube upload failed");
    },

    // The uploaded video's state (youtube.readonly; owner sees status and
    // processingDetails).
    async getVideo(accessToken, videoId) {
      const url = new URL(`${YOUTUBE_API}/videos`);
      url.searchParams.set("part", "status,processingDetails,snippet");
      url.searchParams.set("id", videoId);
      const response = await authed(accessToken, url);
      if (!response.ok)
        throw await googleError(response, "Couldn't read the YouTube video");
      return (await response.json())?.items?.[0] || null;
    },
  };
};
