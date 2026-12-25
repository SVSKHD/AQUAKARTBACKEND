// Explicit contract for GET /v1/crm/social-posts/publishing-history
// (src/routes/crm/socialPosts.js). See docs/SOCIAL_PUBLISHING_HISTORY.md.

const PATH = "/v1/crm/social-posts/publishing-history";

const string = (extra = {}) => ({ type: "string", ...extra });
const at = string({ format: "date-time" });
const counts = {
  type: "object",
  properties: {
    content: {
      type: "integer",
      description: "Unique original content that went live",
    },
    publications: {
      type: "integer",
      description: "Live publications, one for each platform",
    },
  },
};
const query = (name, description, extra = {}) => ({
  name,
  in: "query",
  required: false,
  type: "string",
  description,
  ...extra,
});

const platformResult = {
  type: "object",
  properties: {
    platform: string({ enum: ["instagram", "threads", "youtube"] }),
    status: string({
      enum: [
        "published",
        "failed",
        "uncertain",
        "pending",
        "publishing",
        "processing",
        "skipped",
        "not_sent",
      ],
    }),
    title: string({ description: "YouTube only; the others have no title" }),
    description: string({ description: "The text sent to that platform" }),
    hashtags: { type: "array", items: string() },
    tags: { type: "array", items: string(), description: "YouTube tags" },
    language: string(),
    privacy: string({ enum: ["public", "unlisted", "private"] }),
    url: string({ description: "Live URL" }),
    externalId: string(),
    publishedAt: at,
    plannedAt: at,
    attemptedAt: at,
    error: {
      type: "object",
      properties: { code: string(), message: string(), at },
    },
    skippedReason: string(),
  },
};

const record = {
  type: "object",
  properties: {
    id: string(),
    kind: string({ enum: ["post", "direct"] }),
    postId: string(),
    title: string(),
    format: string({ enum: ["reel", "image"] }),
    topic: string(),
    language: string(),
    status: string({ enum: ["successful", "partial", "pending", "failed"] }),
    needsCheck: { type: "boolean" },
    publications: { type: "integer" },
    date: at,
    source: {
      type: "object",
      properties: {
        kind: string({
          enum: ["claude_mcp", "crm_manual", "crm_automation", "other"],
        }),
        client: string(),
        evidence: string(),
      },
    },
    release: {
      type: "object",
      properties: {
        mode: string({ enum: ["staff", "automatic", "direct"] }),
        scheduled: { type: "boolean" },
      },
    },
    branding: {
      type: "object",
      properties: {
        state: string({
          enum: ["preserved", "no_overlay", "overlay_added", "not_applicable"],
        }),
        embedded: { type: "boolean" },
        keptAsUploaded: { type: "boolean" },
      },
    },
    media: {
      type: "object",
      properties: {
        kind: string({ enum: ["video", "image"] }),
        thumbnailUrl: string(),
        previewUrl: string(),
        durationSec: { type: "number" },
        removed: { type: "boolean" },
        removedAt: at,
      },
    },
    platforms: { type: "array", items: platformResult },
    createdAt: at,
    updatedAt: at,
  },
};

export const applyPublishingHistoryDocs = (doc) => {
  doc.paths[PATH] = {
    get: {
      tags: ["Social Posts"],
      summary: "Publishing history",
      description:
        "social.read. One record for each original video or picture, with its Instagram, Threads and YouTube results, plus counts. Built from existing records; read-only. Dates are in the business time zone (Asia/Kolkata).",
      security: [{ bearerAuth: [] }],
      parameters: [
        query("from", "First day, YYYY-MM-DD"),
        query("to", "Last day, YYYY-MM-DD"),
        query("platform", "Platform", {
          enum: ["instagram", "threads", "youtube"],
        }),
        query("source", "Who made it", {
          enum: ["claude_mcp", "crm_manual", "crm_automation", "other"],
        }),
        query("status", "Overall result", {
          enum: ["successful", "partial", "pending", "failed"],
        }),
        query("topic", "Exact topic, any letter case (see topics)"),
        query("q", "Search titles, texts, tags and links"),
        query("groupBy", "Size of the series buckets (default day)", {
          enum: ["day", "week", "month"],
        }),
        query("page", "Page (default 1)", { type: "integer" }),
        query("limit", "Records a page (default 20, at most 100)", {
          type: "integer",
        }),
      ],
      responses: {
        200: {
          description: "OK",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean" },
              data: {
                type: "object",
                properties: {
                  timezone: string(),
                  generatedAt: at,
                  items: { type: "array", items: record },
                  page: { type: "integer" },
                  pages: { type: "integer" },
                  limit: { type: "integer" },
                  total: { type: "integer" },
                  summary: {
                    type: "object",
                    properties: {
                      ...counts.properties,
                      byPlatform: { type: "object" },
                      bySource: { type: "object" },
                    },
                  },
                  statusCounts: { type: "object" },
                  periods: {
                    type: "object",
                    description: "Now, whatever the date filter",
                    properties: { today: counts, week: counts, month: counts },
                  },
                  series: {
                    type: "object",
                    properties: {
                      groupBy: string(),
                      truncated: { type: "boolean" },
                      buckets: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            start: string({ format: "date" }),
                            ...counts.properties,
                          },
                        },
                      },
                    },
                  },
                  topics: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        topic: string(),
                        count: { type: "integer" },
                      },
                    },
                  },
                  truncated: { type: "boolean" },
                },
              },
            },
          },
        },
        400: { description: "VALIDATION_FAILED (details.field)" },
        401: { description: "Not signed in" },
        403: { description: "Needs social.read" },
      },
    },
  };
  return doc;
};
