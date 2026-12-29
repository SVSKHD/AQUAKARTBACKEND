// Explicit contract for the Aquakart MCP server and its OAuth endpoints.
// MCP is JSON-RPC over Streamable HTTP, so swagger-autogen can't infer it;
// tool schemas are discovered with tools/list (see docs/MCP_BLOG_PUBLISHING.md).
const TAG = "MCP";
const jsonRpc = {
  type: "object",
  properties: {
    jsonrpc: { type: "string", example: "2.0" },
    id: { type: "integer", example: 1 },
    method: { type: "string", example: "tools/call" },
    params: { type: "object" },
  },
  required: ["jsonrpc", "method"],
};
const oauthError = {
  type: "object",
  properties: {
    error: { type: "string", example: "invalid_grant" },
    error_description: { type: "string" },
  },
};

export const applyMcpDocs = (doc) => {
  doc.paths ||= {};
  // swagger-autogen infers a trailing-slash duplicate of router.post("/"),
  // and follows the root-mounted mcpOAuthRouter import into routes/mcp.js,
  // listing the MCP routes again at "/" and "/oauth/consent".
  delete doc.paths["/v1/mcp/"];
  delete doc.paths["/oauth/consent"];
  if (doc.paths["/"] && !doc.paths["/"].put && !doc.paths["/"].patch)
    delete doc.paths["/"];
  doc.paths["/v1/mcp"] = {
    post: {
      tags: [TAG],
      summary: "MCP endpoint (Streamable HTTP, stateless)",
      description:
        "JSON-RPC 2.0 MCP requests: initialize, tools/list, tools/call. Requires `Authorization: Bearer <OAuth access token>` bound to this resource; send `Accept: application/json, text/event-stream`. Tools: aquakart_get_brand_assets (any signed-in connection: official logo files and usage rules); aquakart_list_blogs, aquakart_get_blog, aquakart_get_blog_status (blogs:read); aquakart_create_blog, aquakart_update_blog, aquakart_attach_image (blogs:write); aquakart_upload_image, aquakart_create_image_upload, aquakart_get_image_upload (media:upload); aquakart_import_blog_banner (blogs:write + media:upload; imports a banner from the Aquakart Google Drive folder server-side and attaches it to a draft); aquakart_publish_blog (blogs:publish); aquakart_list_social_drafts, aquakart_get_social_draft (social:read); aquakart_create_social_draft (social:write + media:upload), aquakart_update_social_draft (social:write; publishMode auto_now/auto_scheduled also needs social:autopublish); aquakart_create_reel_upload, aquakart_get_reel_upload (social:upload; finished MP4 Reels, preBranded: true keeps the client's own logo without a server overlay); aquakart_create_reel_draft (social:write + social:upload; publishMode manual by default, auto_now/auto_scheduled publish without approval with social:autopublish while automatic publishing is switched on in the CRM, see docs/SOCIAL_AUTOPUBLISH.md); aquakart_publish_social_post (instagram:publish, approved posts only; approval is CRM-only, see docs/SOCIAL_DRAFTS.md); platforms instagram / threads / youtube and youtube metadata on the Reel draft and update tools (YouTube Shorts, docs/SOCIAL_YOUTUBE.md); aquakart_get_social_connections (social:read; Instagram, Threads and YouTube connection status, no tokens); aquakart_retry_youtube (instagram:publish; a failed YouTube upload again, never Instagram or Threads); aquakart_get_instagram_status, aquakart_list_instagram_posts (instagram:read); aquakart_upload_instagram_image (instagram:upload); aquakart_publish_instagram (instagram:publish); aquakart_cleanup_instagram_asset (instagram:cleanup); aquakart_list_products, aquakart_get_product (products:read); aquakart_create_product (products:write); aquakart_list_coupons, aquakart_get_coupon (coupons:read); aquakart_create_coupon (coupons:write); aquakart_list_categories, aquakart_get_category, aquakart_list_subcategories, aquakart_get_subcategory (categories:read); aquakart_create/update/delete_category and _subcategory (categories:write); aquakart_list_seo, aquakart_get_seo, aquakart_get_seo_readiness (seo:read); aquakart_create_seo, aquakart_update_seo (seo:write). Tool errors return result.isError with the JSON error ({ ok: false, error: { code, message } }) in content[0].text; successful results also carry structuredContent. Body limit 12 MB; rate limit MCP_RATE_LIMIT_PER_MINUTE per grant. 503 when MCP_PUBLIC_BASE_URL is unset.",
      security: [{ bearerAuth: [] }],
      parameters: [
        { name: "body", in: "body", required: true, schema: jsonRpc },
      ],
      responses: {
        200: { description: "JSON-RPC response" },
        401: {
          description:
            "Missing/invalid token; WWW-Authenticate carries resource_metadata",
        },
        413: { description: "Body too large" },
        429: { description: "Rate limited" },
        503: { description: "MCP disabled" },
      },
    },
    get: {
      tags: [TAG],
      summary: "Not supported (stateless server)",
      responses: { 405: { description: "Use POST" } },
    },
    delete: {
      tags: [TAG],
      summary: "Not supported (stateless server)",
      responses: { 405: { description: "Use POST" } },
    },
  };
  doc.paths["/v1/mcp/uploads/{token}"] = {
    put: {
      tags: [TAG],
      summary: "One-time image upload URL",
      description:
        "Created by the aquakart_create_image_upload tool. PUT the raw JPEG/PNG/WebP bytes as the request body (e.g. `curl --fail -sS -T banner.png <uploadUrl>`); the token in the path is the credential, so no Authorization header. Type is checked from the bytes; max MCP_IMAGE_MAX_BYTES (default 5 MB). One successful upload per URL; a rejected file leaves it usable until it expires (MCP_UPLOAD_URL_TTL_SECONDS, default 600). Returns the stored media (mediaId) for aquakart_attach_image. 30 requests / 15 min per IP. The token is never logged.",
      consumes: [
        "application/octet-stream",
        "image/png",
        "image/jpeg",
        "image/webp",
      ],
      parameters: [
        { name: "token", in: "path", type: "string", required: true },
        {
          name: "body",
          in: "body",
          required: true,
          schema: { type: "string", format: "binary" },
        },
      ],
      responses: {
        201: {
          description:
            "Stored: { ok, uploadId, media: { mediaId, publicId, secure_url, ... }, deduplicated }",
        },
        400: { description: "Empty body (VALIDATION_FAILED)" },
        404: { description: "Unknown or expired URL (UPLOAD_NOT_FOUND)" },
        409: {
          description: "Already used (UPLOAD_ALREADY_USED) or in progress",
        },
        413: { description: "Image too large (IMAGE_TOO_LARGE)" },
        415: { description: "Not a JPEG/PNG/WebP (UNSUPPORTED_IMAGE_TYPE)" },
        429: { description: "Rate limited" },
        500: {
          description: "Storing failed (UPLOAD_FAILED); retry the same URL",
        },
      },
    },
  };
  doc.paths["/v1/mcp/reel-uploads/{token}"] = {
    head: {
      tags: [TAG],
      summary: "Resume point of a Reel video upload",
      description:
        "How many bytes of the MP4 the server holds. Headers: Upload-Offset (bytes received), Upload-Length (declared size), Upload-Status (pending | receiving | received | processing | ready | failed). The token in the path is the credential (no Authorization header) and is never logged. 300 requests / 15 min per IP.",
      parameters: [
        { name: "token", in: "path", type: "string", required: true },
      ],
      responses: {
        200: {
          description: "Upload-Offset / Upload-Length / Upload-Status headers",
        },
        404: { description: "Unknown URL (UPLOAD_NOT_FOUND)" },
        410: {
          description:
            "URL expired (UPLOAD_EXPIRED); aquakart_create_reel_upload with the same idempotencyKey gives a new URL, bytes kept",
        },
      },
    },
    put: {
      tags: [TAG],
      summary: "Finished Reel video upload (resumable)",
      description:
        "Created by the aquakart_create_reel_upload tool. PUT the raw MP4 bytes, whole (`curl --fail -sS -X PUT -H 'Content-Type: video/mp4' --data-binary @reel.mp4 <uploadUrl>`) or one byte range with `Content-Range: bytes <start>-<end>/<total>` where start is the HEAD Upload-Offset (start 0 restarts). Streamed to a temp file, never held in memory. Max MCP_REEL_MAX_BYTES (default and maximum 100 MB); the total must equal the size declared to the tool, and the SHA-256 when one was declared (else 422, bytes discarded). After the last byte the server checks the video (MP4/H.264, vertical 9:16, 3-90 s), adds the official Aquakart logo and aquakart.co.in, encodes it for Reels and stores it; poll aquakart_get_reel_upload. The token is never logged. 300 requests / 15 min per IP.",
      consumes: ["video/mp4", "application/octet-stream"],
      parameters: [
        { name: "token", in: "path", type: "string", required: true },
        {
          name: "Content-Range",
          in: "header",
          type: "string",
          required: false,
        },
        {
          name: "body",
          in: "body",
          required: true,
          schema: { type: "string", format: "binary" },
        },
      ],
      responses: {
        200: {
          description:
            "Range stored: { ok, uploadId, status: receiving, receivedBytes, expectedBytes, complete: false } and Upload-Offset",
        },
        201: {
          description:
            "Whole file in: { ok, uploadId, status: received, complete: true } (also when it was already complete: alreadyComplete)",
        },
        400: {
          description:
            "Bad Content-Range / Content-Length (VALIDATION_FAILED) or the transfer stopped (UPLOAD_INTERRUPTED; HEAD and resume)",
        },
        404: { description: "Unknown URL (UPLOAD_NOT_FOUND)" },
        409: {
          description:
            "Wrong start (OFFSET_MISMATCH, Upload-Offset has the right one), another writer (UPLOAD_IN_PROGRESS) or a refused upload (REEL_UPLOAD_FAILED)",
        },
        410: { description: "URL expired (UPLOAD_EXPIRED)" },
        413: { description: "More bytes than declared (RANGE_TOO_LONG)" },
        415: { description: "Not video/mp4 or application/octet-stream" },
        422: {
          description:
            "SHA-256 differs from the declared one (CHECKSUM_MISMATCH)",
        },
        429: { description: "Rate limited" },
        500: { description: "Storing failed (UPLOAD_FAILED); HEAD and resume" },
      },
    },
  };
  doc.paths["/v1/mcp/oauth/consent"] = {
    post: {
      tags: [TAG],
      summary: "Staff sign-in and consent form submit",
      description:
        "Posted by the HTML page from /authorize. Staff sign in with CRM email/password; each granted scope needs its CRM permission (blogs.manage, instagram.publish, products.read/products.manage (also categories), coupons.read/coupons.manage, seo.read/seo.manage, social.read/social.manage (social:read, social:write, social:upload), social.autopublish for social:autopublish (automatic publishing without manual approval; given to no role by default), invoices.audit for invoices:audit, invoices.audit.execute for invoices:actions, analytics.read for insights:read). Redirects to the client's registered redirect_uri with code+state, or error=access_denied. 10 requests / 15 min per IP.",
      consumes: ["application/x-www-form-urlencoded"],
      parameters: [
        { name: "request_id", in: "formData", type: "string", required: true },
        { name: "email", in: "formData", type: "string" },
        {
          name: "password",
          in: "formData",
          type: "string",
          format: "password",
        },
        {
          name: "scope",
          in: "formData",
          type: "array",
          items: { type: "string" },
          collectionFormat: "multi",
        },
        {
          name: "decision",
          in: "formData",
          type: "string",
          enum: ["approve", "deny"],
        },
      ],
      responses: {
        302: { description: "Redirect to client" },
        400: { description: "Form re-shown with an error, or request expired" },
      },
    },
  };
  const oauth = (path, summary, description, method = "post", extra = {}) => {
    doc.paths[path] = {
      [method]: {
        tags: [TAG],
        summary,
        description,
        responses: {
          200: { description: "OK" },
          400: { description: "OAuth error", schema: oauthError },
          ...extra,
        },
      },
    };
  };
  oauth(
    "/.well-known/oauth-protected-resource/v1/mcp",
    "Protected resource metadata (RFC 9728)",
    "resource, authorization_servers, scopes_supported.",
    "get",
  );
  oauth(
    "/.well-known/oauth-protected-resource",
    "Protected resource metadata, path-less form",
    "Same document as /.well-known/oauth-protected-resource/v1/mcp, for clients that probe the root first.",
    "get",
  );
  oauth(
    "/.well-known/oauth-authorization-server",
    "Authorization server metadata (RFC 8414)",
    "Endpoints, S256 PKCE, grant types, scopes.",
    "get",
  );
  oauth(
    "/register",
    "Dynamic client registration (RFC 7591)",
    "Public clients only (no secret issued). redirect_uris must match MCP_OAUTH_ALLOWED_REDIRECT_URIS or be loopback when allowed.",
    "post",
    { 201: { description: "Registered" } },
  );
  oauth(
    "/authorize",
    "Authorization (PKCE S256)",
    "Validates the request and renders the staff sign-in/consent page.",
    "get",
  );
  oauth(
    "/token",
    "Token endpoint",
    "authorization_code (with code_verifier) and refresh_token grants. Refresh tokens rotate; reuse revokes the grant.",
  );
  oauth(
    "/revoke",
    "Token revocation (RFC 7009)",
    "Revokes the whole grant of the given token.",
  );
  doc.securityDefinitions ||= {};
  doc.securityDefinitions.bearerAuth ||= {
    type: "apiKey",
    name: "Authorization",
    in: "header",
  };
  return doc;
};
