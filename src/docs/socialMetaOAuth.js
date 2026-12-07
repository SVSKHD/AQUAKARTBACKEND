// Explicit contracts for Meta OAuth / Connect Instagram
// (src/routes/socialMetaOAuth.js). See docs/SOCIAL_META_OAUTH.md.

const TAG = "Social / Meta OAuth";
const BASE = "/v1/social/meta";

const statusSchema = {
  type: "object",
  properties: {
    platform: { type: "string", example: "instagram" },
    ready: { type: "boolean" },
    missing: { type: "array", items: { type: "string" } },
    problems: { type: "array", items: { type: "string" } },
    appId: { type: "string" },
    redirectUri: { type: "string" },
    configuredAccountId: { type: "string" },
    configuredUsername: { type: "string" },
    tokenStored: { type: "boolean" },
    currentTokenFingerprint: {
      type: "string",
      description: "First 12 hex chars of SHA-256(token); never the token",
    },
    restartRequired: {
      type: "boolean",
      description:
        "The stored token differs from the one publishing loaded at startup",
    },
    connection: {
      type: "object",
      properties: {
        accountId: { type: "string" },
        username: { type: "string" },
        tokenType: { type: "string", example: "SYSTEM_USER" },
        expiresAt: { type: "string", format: "date-time" },
        neverExpires: { type: "boolean" },
        dataAccessExpiresAt: { type: "string", format: "date-time" },
        scopes: { type: "array", items: { type: "string" } },
        tokenFingerprint: { type: "string" },
        connectedAt: { type: "string", format: "date-time" },
        lastCheckedAt: { type: "string", format: "date-time" },
        lastCheckOk: { type: "boolean" },
        lastSuccessAt: { type: "string", format: "date-time" },
        lastError: { type: "string" },
        lastAttemptAt: { type: "string", format: "date-time" },
        lastAttemptError: { type: "string" },
      },
    },
  },
};

export const applySocialMetaOAuthDocs = (doc) => {
  doc.paths[`${BASE}/authorize`] = {
    get: {
      tags: [TAG],
      summary: "Start Connect Instagram (Meta Login for Business)",
      description:
        "settings.manage. Creates a single-use state (10 min) and returns the Meta authorization URL (config_id, response_type=code). JSON when Accept is application/json or format=json; otherwise 302 to Meta. returnTo must be an allowed CRM origin (else admin.aquakart.co.in).",
      security: [{ bearerAuth: [] }],
      parameters: [
        { name: "platform", in: "query", type: "string", default: "instagram" },
        { name: "returnTo", in: "query", type: "string" },
        { name: "format", in: "query", type: "string", enum: ["json"] },
      ],
      responses: {
        200: {
          description: "Authorization URL",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean" },
              authorizeUrl: { type: "string" },
              expiresAt: { type: "string", format: "date-time" },
            },
          },
        },
        302: { description: "Redirect to Meta" },
        400: { description: "UNSUPPORTED_PLATFORM" },
        403: { description: "Insufficient permission" },
        503: {
          description:
            "META_NOT_CONFIGURED (details.missing lists the settings)",
        },
      },
    },
  };
  doc.paths[`${BASE}/callback`] = {
    get: {
      tags: [TAG],
      summary: "Meta OAuth redirect URI (META_REDIRECT_URI)",
      description:
        "Public; called by Meta. Validates and consumes the state, exchanges the code, checks the token (debug_token: valid, this app, not expiring within a day, instagram_basic + instagram_content_publish) and that it reads the configured Instagram account (id and username). Only then replaces INSTAGRAM_ACCESS_TOKEN (aqua-env, encrypted). Always redirects to the CRM: /dashboard?tab=social-posts&meta=connected or &meta=error&reason=<invalid_state|expired_state|replayed_state|denied|authorization_failed|missing_code|code_expired|exchange_failed|token_invalid|token_wrong_app|token_expiring|missing_permissions|wrong_account|not_configured|store_failed|unexpected>. Never puts a token in the URL; not written to access logs.",
      parameters: [
        { name: "code", in: "query", type: "string" },
        { name: "state", in: "query", type: "string" },
        { name: "error", in: "query", type: "string" },
        { name: "error_reason", in: "query", type: "string" },
        { name: "error_description", in: "query", type: "string" },
      ],
      responses: { 302: { description: "Back to the CRM with the result" } },
    },
  };
  doc.paths[`${BASE}/status`] = {
    get: {
      tags: [TAG],
      summary: "Instagram connection status",
      description: "settings.read. Never returns a token or the app secret.",
      security: [{ bearerAuth: [] }],
      parameters: [
        { name: "platform", in: "query", type: "string", default: "instagram" },
      ],
      responses: {
        200: {
          description: "Status",
          schema: {
            type: "object",
            properties: { success: { type: "boolean" }, status: statusSchema },
          },
        },
        403: { description: "Insufficient permission" },
      },
    },
  };
  doc.paths[`${BASE}/test`] = {
    post: {
      tags: [TAG],
      summary: "Test the stored Instagram token against Meta",
      description:
        "settings.manage. Runs the same checks as a new connection on the stored token and records lastCheckedAt / lastCheckOk / lastSuccessAt / lastError.",
      security: [{ bearerAuth: [] }],
      responses: {
        200: {
          description: "Status after the check (lastCheckOk tells the result)",
          schema: {
            type: "object",
            properties: { success: { type: "boolean" }, status: statusSchema },
          },
        },
        403: { description: "Insufficient permission" },
        409: { description: "NOT_CONNECTED: no token stored" },
        503: { description: "META_NOT_CONFIGURED" },
      },
    },
  };
  return doc;
};
