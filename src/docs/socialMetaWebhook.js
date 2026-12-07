// Explicit contracts for the Meta (Instagram) webhook
// (src/routes/socialMetaWebhook.js). See docs/SOCIAL_META_WEBHOOK.md.

const TAG = "Social / Meta webhook";
const PATH = "/v1/social/meta/webhook";

export const applySocialMetaWebhookDocs = (doc) => {
  // Inference adds a trailing-slash copy of the router's "/" routes.
  delete doc.paths[`${PATH}/`];
  doc.paths[PATH] = {
    get: {
      tags: [TAG],
      summary: "Meta subscription verification",
      description:
        "Called by Meta when the callback URL is saved. No staff auth. Returns hub.challenge as text when hub.mode is subscribe and hub.verify_token equals META_WEBHOOK_VERIFY_TOKEN; 403 otherwise (also while the token is not configured).",
      parameters: [
        { name: "hub.mode", in: "query", type: "string", required: true },
        {
          name: "hub.verify_token",
          in: "query",
          type: "string",
          required: true,
        },
        { name: "hub.challenge", in: "query", type: "string", required: true },
      ],
      produces: ["text/plain"],
      responses: {
        200: { description: "The exact hub.challenge value" },
        403: { description: "Verification failed" },
      },
    },
    post: {
      tags: [TAG],
      summary:
        "Meta event delivery (Instagram comments, messages, mentions, …)",
      description:
        "No staff auth. X-Hub-Signature-256 must be sha256=HMAC-SHA256(META_APP_SECRET, raw body). Events are stored once each (duplicate deliveries are acknowledged and skipped), then processed after the reply. Message contents are never logged.",
      parameters: [
        {
          name: "X-Hub-Signature-256",
          in: "header",
          type: "string",
          required: true,
        },
        {
          name: "body",
          in: "body",
          required: true,
          schema: {
            type: "object",
            properties: {
              object: {
                type: "string",
                example: "instagram",
                description: "instagram, page (Facebook) or threads",
              },
              entry: { type: "array", items: { type: "object" } },
            },
          },
        },
      ],
      produces: ["text/plain"],
      responses: {
        200: { description: "EVENT_RECEIVED (stored or already seen)" },
        401: { description: "Missing, malformed or wrong signature" },
        500: { description: "Could not store the events; Meta retries" },
        503: { description: "META_APP_SECRET is not configured" },
      },
    },
  };
  return doc;
};
