import { BlogToolError } from "./errors.js";
import { sanitizeText } from "./metaErrors.js";

// Minimal client for Meta's Instagram Content Publishing API:
//   POST /{ig-user-id}/media           -> container id
//   GET  /{container-id}?fields=status_code,status
//   POST /{ig-user-id}/media_publish   -> media id
//   GET  /{media-id}?fields=id,permalink,timestamp,media_type,caption
//   GET  /{ig-user-id}/media           -> recent media (for reconciliation)
// The access token travels only in the Authorization header. Errors are
// mapped to stable codes; `transient` marks ones safe to retry. Every error
// keeps Meta's sanitized details on `error.meta` (code, subcode, type, trace
// id, user message, HTTP status) for the post's error record.

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80002]);

export class GraphError extends BlogToolError {
  constructor(
    code,
    message,
    { transient = false, status, graphCode, graph = null } = {},
  ) {
    const meta = {
      httpStatus: status,
      graphCode,
      graphSubcode: Number(graph?.error_subcode) || undefined,
      graphType: graph?.type ? sanitizeText(graph.type, 80) : undefined,
      fbtraceId: graph?.fbtrace_id
        ? sanitizeText(graph.fbtrace_id, 80)
        : undefined,
      userMessage:
        graph?.error_user_msg || graph?.error_user_title
          ? sanitizeText(
              [graph.error_user_title, graph.error_user_msg]
                .filter(Boolean)
                .join(": "),
            )
          : undefined,
    };
    const details = Object.fromEntries(
      Object.entries({
        graphCode,
        graphSubcode: meta.graphSubcode,
        fbtraceId: meta.fbtraceId,
        httpStatus: status,
      }).filter(([, value]) => value !== undefined),
    );
    super(code, message, Object.keys(details).length ? details : undefined);
    this.transient = transient;
    this.retryable = transient;
    this.httpStatus = status;
    this.meta = meta;
  }
}

export const createInstagramGraph = (
  config,
  { fetchImpl = globalThis.fetch } = {},
) => {
  const base = `${config.graphBaseUrl}/${config.apiVersion}`;

  const call = async (method, path, params = {}) => {
    if (!config.configured) {
      throw new GraphError(
        "INSTAGRAM_NOT_CONFIGURED",
        "Instagram publishing is not configured on the server",
      );
    }
    const url = new URL(`${base}/${path}`);
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      if (method === "GET") url.searchParams.set(key, String(value));
      else body.set(key, String(value));
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${config.accessToken}`,
          ...(method === "GET"
            ? {}
            : { "content-type": "application/x-www-form-urlencoded" }),
        },
        body: method === "GET" ? undefined : body,
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      });
    } catch (error) {
      const timeout =
        error?.name === "TimeoutError" || error?.name === "AbortError";
      throw new GraphError(
        timeout ? "META_TIMEOUT" : "META_UNREACHABLE",
        timeout ? "Meta did not answer in time" : "Could not reach Meta",
        { transient: true },
      );
    }
    let data = null;
    try {
      data = await response.json();
    } catch (_error) {
      data = null;
    }
    if (response.ok && data && !data.error) return data;

    const graph = data?.error || {};
    const graphCode = Number(graph.code) || undefined;
    if (graphCode === 190 || response.status === 401) {
      throw new GraphError(
        "INSTAGRAM_TOKEN_INVALID",
        "The Instagram access token is invalid or expired",
        {
          status: response.status,
          graphCode,
          graph,
        },
      );
    }
    if (RATE_LIMIT_CODES.has(graphCode) || response.status === 429) {
      throw new GraphError(
        "META_RATE_LIMITED",
        "Meta rate limit reached; retry later",
        {
          transient: true,
          status: response.status,
          graphCode,
          graph,
        },
      );
    }
    if (graphCode === 100 && graph.error_subcode === 33) {
      throw new GraphError("META_NOT_FOUND", "Object not found on Instagram", {
        status: response.status,
        graphCode,
        graph,
      });
    }
    const transient =
      response.status >= 500 ||
      graph.is_transient === true ||
      graphCode === 2 ||
      graphCode === 1;
    throw new GraphError(
      transient ? "META_UNAVAILABLE" : "META_REQUEST_REJECTED",
      // Meta's own message (sanitized; it never should contain the token).
      sanitizeText(graph.message || `Meta answered ${response.status}`),
      { transient, status: response.status, graphCode, graph },
    );
  };

  return {
    // IMAGE (default): image_url + alt_text. REELS: media_type=REELS with
    // video_url; share_to_feed shows the Reel in the main grid too.
    // STORIES: media_type=STORIES with video_url (no caption on Stories).
    createContainer: ({
      imageUrl,
      videoUrl,
      mediaType,
      caption,
      altText,
      shareToFeed,
      thumbOffsetMs,
    }) =>
      call(
        "POST",
        `${config.userId}/media`,
        mediaType === "REELS"
          ? {
              media_type: "REELS",
              video_url: videoUrl,
              caption,
              share_to_feed: shareToFeed === false ? "false" : "true",
              // Cover frame (ms into the video): slide Reels show slide 1
              // with its text, not the first frame before the text fades in.
              ...(Number.isInteger(thumbOffsetMs) && thumbOffsetMs > 0
                ? { thumb_offset: String(thumbOffsetMs) }
                : {}),
            }
          : mediaType === "STORIES"
            ? videoUrl
              ? { media_type: "STORIES", video_url: videoUrl }
              : { media_type: "STORIES", image_url: imageUrl }
            : {
                image_url: imageUrl,
                caption,
                alt_text: altText,
              },
      ).then((d) => d.id),
    getContainer: (containerId) =>
      call("GET", containerId, { fields: "status_code,status" }),
    publishContainer: (containerId) =>
      call("POST", `${config.userId}/media_publish`, {
        creation_id: containerId,
      }).then((d) => d.id),
    getMedia: (mediaId) =>
      call("GET", mediaId, {
        fields: "id,permalink,timestamp,media_type,media_product_type,caption",
      }),
    // Stories live for 24 hours (reconciliation after an unclear publish).
    recentStories: () =>
      call("GET", `${config.userId}/stories`, {
        fields: "id,timestamp,media_type,media_product_type,permalink",
      }).then((d) => d.data || []),
    // Social SEO (read-only). Hashtag search needs Meta's "Instagram Public
    // Content Access" feature and is limited to 30 unique hashtags per 7
    // days per account; Business Discovery reads public business accounts.
    hashtagId: (name) =>
      call("GET", "ig_hashtag_search", {
        user_id: config.userId,
        q: name,
      }).then((d) => d.data?.[0]?.id || null),
    hashtagTopMedia: (hashtagId, limit = 25) =>
      call("GET", `${hashtagId}/top_media`, {
        user_id: config.userId,
        fields:
          "id,caption,like_count,comments_count,timestamp,permalink,media_type",
        limit,
      }).then((d) => d.data || []),
    businessDiscovery: (username, limit = 12) =>
      call("GET", config.userId, {
        fields: `business_discovery.username(${username}){username,name,followers_count,media_count,media.limit(${limit}){id,caption,like_count,comments_count,timestamp,permalink,media_type,media_product_type}}`,
      }).then((d) => d.business_discovery || null),
    recentMedia: (limit = 10) =>
      call("GET", `${config.userId}/media`, {
        fields: "id,permalink,timestamp,caption",
        limit,
      }).then((d) => d.data || []),
  };
};
