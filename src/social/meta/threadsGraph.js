import { GraphError } from "../../services/mcp/instagramGraph.js";
import { THREADS_GRAPH_ORIGIN } from "./config.js";

// Minimal client for Meta's Threads API (graph.threads.net), kept apart from
// the Instagram Graph client: its own app, token and host.
//
//   Auth (no version prefix):
//     POST /oauth/access_token            code -> short-lived token + user_id
//     GET  /access_token                  th_exchange_token -> long-lived (60 d)
//     GET  /refresh_access_token          th_refresh_token  -> new long-lived
//   Graph (/{version}/...):
//     GET  /me?fields=id,username         who the token belongs to
//     GET  /debug_token                   validity, scopes, expiry (best effort)
//     POST /{user-id}/threads             container (IMAGE / VIDEO + text)
//     GET  /{container-id}?fields=status,error_message
//     POST /{user-id}/threads_publish     container -> media id
//     GET  /{media-id}?fields=id,permalink,timestamp,media_type
//     GET  /{user-id}/threads             recent posts (reconciliation)
//     GET  /{user-id}/threads_publishing_limit
//
// Tokens travel in the POST body or the query string of the request to Meta
// only; URLs are never logged and error texts are sanitized (metaErrors).
// Errors reuse GraphError with THREADS_* / META_* codes; `transient` marks
// the ones that are safe to retry.

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80002]);

export const createThreadsGraph = ({
  getConfig,
  fetchImpl = globalThis.fetch,
  origin = THREADS_GRAPH_ORIGIN,
} = {}) => {
  const request = async (
    method,
    path,
    params = {},
    { versioned = true, token } = {},
  ) => {
    const config = getConfig();
    const prefix = versioned ? `/${config.apiVersion || "v1.0"}` : "";
    const url = new URL(`${origin}${prefix}/${path}`);
    const accessToken = token === undefined ? config.accessToken : token;
    const all = { ...params };
    if (accessToken) all.access_token = accessToken;
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(all)) {
      if (value === undefined || value === null) continue;
      if (method === "GET") url.searchParams.set(key, String(value));
      else body.set(key, String(value));
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers:
          method === "GET"
            ? {}
            : { "content-type": "application/x-www-form-urlencoded" },
        body: method === "GET" ? undefined : body,
        signal: AbortSignal.timeout(config.requestTimeoutMs || 30000),
      });
    } catch (error) {
      const timeout =
        error?.name === "TimeoutError" || error?.name === "AbortError";
      throw new GraphError(
        timeout ? "META_TIMEOUT" : "META_UNREACHABLE",
        timeout ? "Threads did not answer in time" : "Could not reach Threads",
        { transient: true },
      );
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.ok && data && !data.error) return data;

    const graph = data?.error || {};
    const graphCode = Number(graph.code) || undefined;
    const base = { status: response.status, graphCode, graph };
    if (graphCode === 190 || response.status === 401)
      throw new GraphError(
        "THREADS_TOKEN_INVALID",
        "The Threads access token is invalid or expired",
        base,
      );
    if (RATE_LIMIT_CODES.has(graphCode) || response.status === 429)
      throw new GraphError(
        "META_RATE_LIMITED",
        "Threads rate limit reached; retry later",
        { ...base, transient: true },
      );
    if (graphCode === 10 || graphCode === 200)
      throw new GraphError(
        "THREADS_PERMISSION_DENIED",
        "The Threads token lacks a needed permission",
        base,
      );
    if (graphCode === 100 && Number(graph.error_subcode) === 33)
      throw new GraphError(
        "META_NOT_FOUND",
        "Object not found on Threads",
        base,
      );
    const transient =
      response.status >= 500 ||
      graph.is_transient === true ||
      graphCode === 1 ||
      graphCode === 2;
    throw new GraphError(
      transient ? "META_UNAVAILABLE" : "META_REQUEST_REJECTED",
      graph.message || `Threads answered HTTP ${response.status}`,
      { ...base, transient },
    );
  };

  const userPath = (userId) => userId || "me";

  return {
    // --- auth ---------------------------------------------------------
    exchangeCode: ({ code, redirectUri }) => {
      const config = getConfig();
      return request(
        "POST",
        "oauth/access_token",
        {
          client_id: config.appId,
          client_secret: config.appSecret,
          grant_type: "authorization_code",
          redirect_uri: redirectUri || config.redirectUri,
          code,
        },
        { versioned: false, token: null },
      );
    },
    exchangeLongLived: (shortToken) =>
      request(
        "GET",
        "access_token",
        {
          grant_type: "th_exchange_token",
          client_secret: getConfig().appSecret,
        },
        { versioned: false, token: shortToken },
      ),
    refresh: (token) =>
      request(
        "GET",
        "refresh_access_token",
        { grant_type: "th_refresh_token" },
        { versioned: false, token },
      ),
    me: (token) =>
      request("GET", "me", { fields: "id,username,name" }, { token }),
    debugToken: (token) =>
      request("GET", "debug_token", { input_token: token }, { token }),

    // --- publishing -----------------------------------------------------
    createContainer: async ({
      userId,
      mediaType,
      imageUrl,
      videoUrl,
      text,
    }) => {
      const result = await request("POST", `${userPath(userId)}/threads`, {
        media_type: mediaType,
        image_url: imageUrl,
        video_url: videoUrl,
        text,
      });
      if (!result?.id)
        throw new GraphError(
          "META_REQUEST_REJECTED",
          "Threads did not return a container id",
        );
      return String(result.id);
    },
    getContainer: (containerId) =>
      request("GET", containerId, { fields: "id,status,error_message" }),
    publishContainer: async ({ userId, containerId }) => {
      const result = await request(
        "POST",
        `${userPath(userId)}/threads_publish`,
        { creation_id: containerId },
      );
      if (!result?.id)
        throw Object.assign(
          new GraphError(
            "THREADS_PUBLISH_UNCERTAIN",
            "Threads did not return a post id",
          ),
          { uncertain: true },
        );
      return String(result.id);
    },
    getMedia: (mediaId) =>
      request("GET", mediaId, {
        fields: "id,permalink,timestamp,media_type,shortcode",
      }),
    recentPosts: async (userId, limit = 10) => {
      const result = await request("GET", `${userPath(userId)}/threads`, {
        fields: "id,timestamp,media_type,permalink",
        limit,
      });
      return Array.isArray(result?.data) ? result.data : [];
    },
    publishingLimit: async (userId) => {
      const result = await request(
        "GET",
        `${userPath(userId)}/threads_publishing_limit`,
        { fields: "quota_usage,config" },
      );
      return Array.isArray(result?.data) ? result.data[0] || null : null;
    },
  };
};
