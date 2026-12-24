// Explicit contracts for Connect YouTube (Google OAuth) and the YouTube
// options of a social post (src/routes/socialYoutube.js,
// src/routes/crm/socialPosts.js). See docs/SOCIAL_YOUTUBE.md.

const TAG = "Social / YouTube";
const BASE = "/v1/social/youtube";
const POSTS = "/v1/crm/social-posts/{id}";

const statusSchema = {
  type: "object",
  properties: {
    platform: { type: "string", example: "youtube" },
    ready: {
      type: "boolean",
      description: "Client id, secret and redirect URI are set",
    },
    missing: { type: "array", items: { type: "string" } },
    problems: { type: "array", items: { type: "string" } },
    tokenStored: {
      type: "boolean",
      description: "A refresh token is stored (never shown)",
    },
    health: {
      type: "string",
      enum: [
        "connected",
        "unchecked",
        "needs_reconnect",
        "error",
        "not_connected",
        "not_configured",
      ],
    },
    connection: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        title: { type: "string" },
        handle: { type: "string" },
        pictureUrl: { type: "string" },
        scopes: { type: "array", items: { type: "string" } },
        tokenFingerprint: {
          type: "string",
          description: "First 12 hex of SHA-256; never the token",
        },
        connectedAt: { type: "string", format: "date-time" },
        lastCheckedAt: { type: "string", format: "date-time" },
        lastCheckOk: { type: "boolean" },
        lastError: { type: "string" },
        needsReconnect: { type: "boolean" },
      },
    },
  },
};

const ok = (properties) => ({
  200: {
    description: "OK",
    schema: {
      type: "object",
      properties: { success: { type: "boolean" }, ...properties },
    },
  },
});

export const applySocialYoutubeDocs = (doc) => {
  doc.paths[`${BASE}/authorize`] = {
    get: {
      tags: [TAG],
      summary: "Start Connect YouTube (Google OAuth)",
      description:
        "settings.manage. Creates a single-use state (10 min) and returns Google's authorization URL (access_type=offline, prompt=consent, scopes youtube.upload + youtube.readonly). JSON when Accept is application/json or format=json; otherwise 302.",
      security: [{ bearerAuth: [] }],
      parameters: [
        { name: "returnTo", in: "query", type: "string" },
        { name: "format", in: "query", type: "string", enum: ["json"] },
      ],
      responses: {
        ...ok({
          authorizeUrl: { type: "string" },
          expiresAt: { type: "string", format: "date-time" },
        }),
        302: { description: "Redirect to Google" },
        503: {
          description: "YOUTUBE_NOT_CONFIGURED (details.missing / problems)",
        },
      },
    },
  };
  doc.paths[`${BASE}/callback`] = {
    get: {
      tags: [TAG],
      summary: "Google OAuth callback (public)",
      description:
        "Google redirects here (YOUTUBE_REDIRECT_URI). Consumes the state once, exchanges the code, checks the scopes and the channel, stores the refresh token encrypted in aqua-env and redirects to the CRM with meta=connected|error, platform=youtube and a reason. Never logs the code or state.",
      parameters: [
        { name: "state", in: "query", type: "string" },
        { name: "code", in: "query", type: "string" },
        { name: "error", in: "query", type: "string" },
      ],
      responses: { 302: { description: "Back to the CRM" } },
    },
  };
  doc.paths[`${BASE}/status`] = {
    get: {
      tags: [TAG],
      summary: "YouTube connection status",
      description: "settings.read. Channel, picture and health; no token.",
      security: [{ bearerAuth: [] }],
      responses: ok({ status: statusSchema }),
    },
  };
  doc.paths[`${BASE}/test`] = {
    post: {
      tags: [TAG],
      summary: "Test the YouTube connection",
      description:
        "settings.manage. Refreshes the access token and reads the channel.",
      security: [{ bearerAuth: [] }],
      responses: ok({ status: statusSchema }),
    },
  };
  doc.paths[`${BASE}/disconnect`] = {
    post: {
      tags: [TAG],
      summary: "Disconnect YouTube",
      description:
        "settings.manage. Revokes the token at Google and removes it from aqua-env. Uploads wait (failed: YOUTUBE_NOT_CONNECTED) until it is connected again.",
      security: [{ bearerAuth: [] }],
      responses: ok({
        disconnected: { type: "boolean" },
        revoked: { type: "boolean" },
        status: statusSchema,
      }),
    },
  };
  const idParam = { name: "id", in: "path", required: true, type: "string" };
  doc.paths[`${POSTS}/youtube`] = {
    put: {
      tags: ["Social Posts"],
      summary: "YouTube tick and metadata of a Reel",
      description:
        "social.manage. enabled (true/false/null = the platforms list) and youtube { title ≤100, description ≤5000, tags (≤500 chars total), categoryId, language, audioLanguage, privacy public|unlisted|private, madeForKids, containsSyntheticMedia, notifySubscribers }. Reels only; refused once the upload started. Approval stays.",
      security: [{ bearerAuth: [] }],
      parameters: [
        idParam,
        {
          name: "body",
          in: "body",
          schema: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              expectedRevision: { type: "string" },
              youtube: { type: "object" },
            },
          },
        },
      ],
      responses: ok({ post: { type: "object" } }),
    },
  };
  for (const [path, summary, description] of [
    [
      "retry",
      "Retry the YouTube upload",
      "social.review + instagram.publish. A failed / uncertain / skipped upload goes again; a video YouTube has is only checked, a rejected one is uploaded anew. Instagram and Threads are never published again.",
    ],
    [
      "skip",
      "Skip YouTube for this post",
      "social.review + instagram.publish. A waiting / failed / uncertain upload is skipped (lets the media cleanup run).",
    ],
  ])
    doc.paths[`${POSTS}/youtube/${path}`] = {
      post: {
        tags: ["Social Posts"],
        summary,
        description,
        security: [{ bearerAuth: [] }],
        parameters: [idParam],
        responses: ok({ post: { type: "object" } }),
      },
    };
  return doc;
};
