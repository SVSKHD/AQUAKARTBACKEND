import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { MCP_SCOPES } from "./config.js";
import { toBlogToolError } from "./errors.js";
import { IDEMPOTENCY_KEY, OBJECT_ID, SLUG } from "../../validators/mcp/blog.js";
import { registerTaxonomySeoTools } from "./taxonomySeoSchemas.js";
import { registerInvoiceTools } from "./invoiceSchemas.js";
import { registerInsightTools } from "./insightTools.js";
import { registerSocialTools } from "./socialSchemas.js";
import { registerReelUploadTools } from "./reelUploadSchemas.js";
import { DRIVE_FILE_ID } from "./googleDrive.js";

// Tool catalogue of the Aquakart MCP server. One McpServer is built per
// HTTP request (stateless Streamable HTTP) with the caller's verified
// OAuth identity. Every tool:
// - has a strict input schema (unknown arguments are rejected) and an
//   output schema for its structured result
// - names its OAuth scopes (securitySchemes) and enforces them on call;
//   a missing scope returns INSUFFICIENT_SCOPE plus an OAuth step-up hint
// - returns { ok: true, ...data, correlationId } or an isError result with
//   { ok: false, error: { code, message, details? }, correlationId }

const objectId = z.string().regex(OBJECT_ID, "must be a 24-character id");
const idempotencyKey = z
  .string()
  .regex(IDEMPOTENCY_KEY, "8-128 letters, digits, '.', '_', ':' or '-'")
  .describe(
    "Unique per intended action (e.g. blog-2026-11-06). Reuse the SAME key when retrying after a timeout; never reuse it for a different action.",
  );
const expectedRevision = z
  .string()
  .max(40)
  .optional()
  .describe(
    "Revision from your last read; the call fails with REVISION_CONFLICT if the blog changed since.",
  );
const textList = (maxItems, maxChars) =>
  z.array(z.string().max(maxChars)).max(maxItems);

// ChatGPT file param (Apps SDK "openai/fileParams"); all four properties
// must be declared. The server downloads download_url from trusted hosts only.
const fileParam = z
  .object({
    download_url: z.string().url(),
    file_id: z.string().min(1).max(256),
    mime_type: z.string().max(100).optional(),
    file_name: z.string().max(255).optional(),
  })
  .describe("Image file provided by the MCP host (ChatGPT file param).");
const imageBase64 = z
  .string()
  .min(16)
  .max(12 * 1024 * 1024)
  .describe(
    "Base64 image bytes (JPEG/PNG/WebP) for clients without file params, e.g. Claude. Optional data: prefix.",
  );

const contentFields = {
  shortDescription: z
    .string()
    .max(320)
    .describe("Meta description, ideally 140-160 characters."),
  summary: z.string().max(2000),
  keywords: textList(30, 80),
  keyphrases: textList(15, 120),
  keyHighlights: textList(10, 300),
  tags: textList(20, 60),
  notes: z.string().max(300).describe("Editor note; not shown publicly."),
  titleImageAlt: z
    .string()
    .max(200)
    .describe(
      "Alt text for the banner (title image): what it shows, for screen readers and SEO.",
    ),
  brand: z.string().min(1).max(60),
  category: objectId.nullable().describe("AquaCategory id or null"),
  subCategory: objectId
    .nullable()
    .describe("AquaSubCategory id under the category, or null"),
  product: objectId.nullable().describe("AquaProduct id or null"),
  categories: z
    .array(objectId)
    .max(25)
    .describe(
      "Every AquaCategory the blog belongs to. Replaces the stored list; the first becomes category. Send category alone to change only the primary.",
    ),
  subCategories: z
    .array(objectId)
    .max(25)
    .describe(
      "Every AquaSubCategory; each must be under one of the blog's categories. Replaces the stored list; the first becomes subCategory.",
    ),
  relatedProducts: z
    .array(objectId)
    .max(24)
    .describe(
      "Products the blog is about (shown on their product pages). Replaces the stored list; the first becomes product.",
    ),
};
const optionalShape = (shape) =>
  Object.fromEntries(
    Object.entries(shape).map(([key, schema]) => [key, schema.optional()]),
  );

const blogSummary = z.object({
  blogId: z.string(),
  title: z.string(),
  slug: z.string().nullable(),
  status: z.enum(["draft", "published"]),
  createdAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
  hasTitleImage: z.boolean(),
  source: z.string(),
  revision: z.string(),
  publicUrl: z
    .string()
    .nullable()
    .describe("Live storefront URL; null until published"),
  adminUrl: z
    .string()
    .nullable()
    .describe(
      "CRM link for staff when the server has one configured; otherwise null",
    ),
});
const media = z.object({ id: z.string(), secure_url: z.string() });
const blogFull = blogSummary.extend({
  description: z.string(),
  shortDescription: z.string(),
  summary: z.string(),
  keywords: z.string(),
  keyphrases: z.string(),
  keyHighlights: z.array(z.string()),
  tags: z.array(z.string()),
  notes: z.string(),
  brand: z.string(),
  titleImageAlt: z.string(),
  category: z.string().nullable(),
  subCategory: z.string().nullable(),
  product: z.string().nullable(),
  categories: z.array(z.string()),
  subCategories: z.array(z.string()),
  relatedProducts: z.array(z.string()),
  linkSuggestions: z
    .object({
      categories: z.array(z.string()),
      subCategories: z.array(z.string()),
      relatedProducts: z.array(z.string()),
    })
    .describe(
      "Extra links suggested by blog automation. Not applied and not public; to approve one, send it in categories / subCategories / relatedProducts.",
    ),
  titleImages: z.array(media),
  photos: z.array(media),
  wordCount: z.number(),
});
const igAsset = z.object({
  assetId: z.string(),
  status: z.string(),
  cloudinaryPublicId: z.string(),
  imageUrl: z.string().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  caption: z.string().nullable(),
  instagramMediaId: z.string().nullable(),
  permalink: z.string().nullable(),
  publishedAt: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  cleanupStatus: z.string(),
  cleanupAfter: z.string().nullable(),
  cleanedAt: z.string().nullable(),
  lastError: z.object({ code: z.string(), message: z.string() }).nullable(),
  createdAt: z.string().nullable(),
});
const envelope = (shape, write = false) =>
  z.object({
    ok: z.literal(true),
    correlationId: z.string(),
    ...(write ? { operationId: z.string(), replayed: z.boolean() } : {}),
    ...shape,
  });

const lookupInput = z
  .strictObject({
    blogId: objectId.optional(),
    slug: z.string().regex(SLUG).max(80).optional(),
  })
  .refine((value) => Boolean(value.blogId) !== Boolean(value.slug), {
    message: "Provide exactly one of blogId or slug",
  });
const imageInput = (extra = {}) =>
  z
    .strictObject({
      idempotencyKey,
      image: fileParam.optional(),
      imageBase64: imageBase64.optional(),
      ...extra,
    })
    .refine((value) => Boolean(value.image) !== Boolean(value.imageBase64), {
      message: "Provide exactly one of image or imageBase64",
    });

const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: true,
};
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: true,
};

const ref = z.object({ id: z.string(), title: z.string() }).nullable();
const productSummary = z.object({
  productId: z.string(),
  title: z.string(),
  shortName: z.string().nullable(),
  slug: z.string().nullable(),
  code: z.string().nullable(),
  sku: z.string().nullable(),
  brand: z.string(),
  price: z.number().nullable(),
  discountPrice: z.number().nullable(),
  stock: z.number().nullable(),
  category: ref,
  subCategory: ref,
  categories: z
    .array(z.object({ id: z.string(), title: z.string() }))
    .describe("Every category the product is listed under; first = category"),
  subCategories: z
    .array(z.object({ id: z.string(), title: z.string() }))
    .describe("Every subcategory; first = subCategory"),
  imageUrl: z.string().nullable(),
  merchantEnabled: z.boolean(),
  createdAt: z.string().nullable(),
});
const productFull = productSummary.extend({
  description: z.string(),
  keywords: z.string(),
  notes: z.string(),
  gtin: z.string().nullable(),
  mpn: z.string().nullable(),
  condition: z.string(),
  googleProductCategory: z.string().nullable(),
  productType: z.string().nullable(),
  shippingWeight: z.string().nullable(),
  photos: z.array(media),
  ratings: z.number(),
  numberOfReviews: z.number(),
  relatedProducts: z
    .array(z.string())
    .describe("Staff-set related product ids, shown first on its page"),
  complementaryProducts: z
    .array(z.string())
    .describe("Staff-set goes-with product ids"),
});
const couponView = z.object({
  couponId: z.string(),
  code: z.string(),
  description: z.string(),
  status: z.enum(["draft", "active", "paused", "archived"]),
  discountType: z.enum(["percentage", "fixed"]),
  discountValue: z.number(),
  maxDiscount: z.number().nullable(),
  minimumOrder: z.number(),
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  usageLimit: z.number().nullable(),
  usageCount: z.number(),
  perUserLimit: z.number(),
  firstOrderOnly: z.boolean(),
  stackable: z.boolean(),
  productIds: z.array(z.string()),
  categoryIds: z.array(z.string()),
  targetedAccounts: z.number(),
  createdAt: z.string().nullable(),
});
const shortText = (max) => z.string().min(1).max(max);
const isoDate = z
  .string()
  .datetime({ offset: true })
  .describe("ISO 8601 date-time, e.g. 2026-12-31T23:59:59+05:30");

const registerCatalogTools = (register, catalogTools) => {
  register(
    "aquakart_list_products",
    {
      title: "List products",
      description:
        "List Aquakart catalogue products (title, brand, price, offer price, stock, category, first image), newest first. Dealer prices are never returned.",
      scopes: [MCP_SCOPES.productsRead],
      input: z.strictObject({
        query: z
          .string()
          .max(100)
          .optional()
          .describe(
            "Case-insensitive search in title, short name, code, SKU, brand",
          ),
        category: objectId.optional().describe("AquaCategory id"),
        inStock: z.boolean().optional(),
        page: z.number().int().min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      output: envelope({
        products: z.array(productSummary),
        page: z.number(),
        limit: z.number(),
        total: z.number(),
      }),
      annotations: READ,
    },
    (args) => catalogTools.listProducts(args),
  );
  register(
    "aquakart_get_product",
    {
      title: "Get product",
      description:
        "One product's full details: description (HTML), SEO/merchant fields, photos and rating summary. No dealer price or reviewer details.",
      scopes: [MCP_SCOPES.productsRead],
      input: z.strictObject({ productId: objectId }),
      output: envelope({ product: productFull }),
      annotations: READ,
    },
    (args) => catalogTools.getProduct(args),
  );
  register(
    "aquakart_create_product",
    {
      title: "Add product",
      description:
        "Add a new product to the catalogue. Products have no draft state: it is visible on the live storefront immediately (kept out of the Google Merchant feed unless merchantEnabled is true). Upload 1-10 images with aquakart_upload_image first and pass their mediaIds. Rejects duplicate titles and SKUs.",
      scopes: [MCP_SCOPES.productsWrite],
      input: z.strictObject({
        idempotencyKey,
        title: shortText(120),
        description: z
          .string()
          .min(1)
          .max(100000)
          .describe("Product description as HTML (sanitized)"),
        price: z.number().min(0).max(999999).describe("Selling price in INR"),
        discountPrice: z
          .number()
          .min(0)
          .max(999999)
          .optional()
          .describe("Offer price in INR; must be below price"),
        stock: z.number().int().min(0).max(1000000),
        brand: shortText(60),
        mediaIds: z
          .array(objectId)
          .min(1)
          .max(10)
          .describe(
            "mediaIds from aquakart_upload_image; first is the main photo",
          ),
        category: objectId.optional(),
        subCategory: objectId.optional(),
        categories: z
          .array(objectId)
          .min(1)
          .max(25)
          .optional()
          .describe(
            "Every category the product is listed under (first = primary). Use instead of category to list it in several collections.",
          ),
        subCategories: z
          .array(objectId)
          .min(1)
          .max(25)
          .optional()
          .describe(
            "Every subcategory (first = primary); each must be under one of the categories",
          ),
        relatedProducts: z
          .array(objectId)
          .max(24)
          .optional()
          .describe("Related products, shown first on its page"),
        complementaryProducts: z
          .array(objectId)
          .max(24)
          .optional()
          .describe("Goes-with products (e.g. a pre-filter for an RO)"),
        shortName: z.string().max(80).optional(),
        slug: z.string().regex(SLUG).max(120).optional(),
        code: z.string().max(60).optional(),
        sku: z.string().max(60).optional(),
        gtin: z.string().max(20).optional(),
        mpn: z.string().max(60).optional(),
        keywords: textList(30, 80).optional(),
        notes: z.string().max(300).optional(),
        condition: z.enum(["new", "refurbished", "used"]).optional(),
        googleProductCategory: z.string().max(200).optional(),
        productType: z.string().max(200).optional(),
        shippingWeight: z.string().max(40).optional(),
        merchantEnabled: z
          .boolean()
          .optional()
          .describe("Include in the Google Merchant feed (default false)"),
      }),
      output: envelope({ product: productSummary }, true),
      annotations: { ...WRITE, openWorldHint: true },
    },
    (args, ctx) => catalogTools.createProduct(args, ctx),
  );
  register(
    "aquakart_list_coupons",
    {
      title: "List coupons",
      description:
        "List coupons with discount, validity, limits, usage count and status, newest first. Customer-targeted coupons show only how many accounts they target.",
      scopes: [MCP_SCOPES.couponsRead],
      input: z.strictObject({
        status: z.enum(["draft", "active", "paused", "archived"]).optional(),
        query: z.string().max(32).optional().describe("Code search"),
        page: z.number().int().min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      output: envelope({
        coupons: z.array(couponView),
        page: z.number(),
        limit: z.number(),
        total: z.number(),
      }),
      annotations: READ,
    },
    (args) => catalogTools.listCoupons(args),
  );
  register(
    "aquakart_get_coupon",
    {
      title: "Get coupon",
      description: "One coupon by couponId or code.",
      scopes: [MCP_SCOPES.couponsRead],
      input: z
        .strictObject({
          couponId: objectId.optional(),
          code: z.string().min(3).max(32).optional(),
        })
        .refine((value) => Boolean(value.couponId) !== Boolean(value.code), {
          message: "Provide exactly one of couponId or code",
        }),
      output: envelope({ coupon: couponView }),
      annotations: READ,
    },
    (args) => catalogTools.getCoupon(args),
  );
  register(
    "aquakart_create_coupon",
    {
      title: "Create coupon",
      description:
        "Create a coupon. Saved as a DRAFT (not usable at checkout) unless status is 'active'. Percentage discounts are capped at 100; endsAt must be in the future. Optional product/category restrictions. Rejects codes that already exist.",
      scopes: [MCP_SCOPES.couponsWrite],
      input: z.strictObject({
        idempotencyKey,
        code: z
          .string()
          .min(3)
          .max(32)
          .describe("3-32 letters, digits, '_' or '-'; stored uppercase"),
        description: z.string().max(300).optional(),
        discountType: z.enum(["percentage", "fixed"]),
        discountValue: z
          .number()
          .positive()
          .max(1000000)
          .describe("Percent (1-100) or fixed INR amount"),
        maxDiscount: z
          .number()
          .min(0)
          .max(1000000)
          .optional()
          .describe("Cap in INR for percentage coupons"),
        minimumOrder: z.number().min(0).max(10000000).optional(),
        startsAt: isoDate.optional().describe("Defaults to now"),
        endsAt: isoDate,
        usageLimit: z.number().int().min(1).max(1000000).optional(),
        perUserLimit: z.number().int().min(1).max(1000).optional(),
        firstOrderOnly: z.boolean().optional(),
        stackable: z.boolean().optional(),
        productIds: z.array(objectId).max(100).optional(),
        categoryIds: z.array(objectId).max(50).optional(),
        status: z
          .enum(["draft", "active"])
          .optional()
          .describe("Default draft; 'active' makes it usable at checkout now"),
      }),
      output: envelope({ coupon: couponView }, true),
      annotations: { ...WRITE, openWorldHint: true },
    },
    (args, ctx) => catalogTools.createCoupon(args, ctx),
  );
};

export const TOOL_SCOPES = {};

export const createAquakartMcpServer = ({
  blogTools,
  instagramTools,
  catalogTools,
  taxonomySeoTools,
  invoiceAuditTools,
  invoiceActionTools,
  insightTools = null,
  socialTools,
  reelUploadTools = null,
  auth,
  correlationId,
  resourceMetadataUrl,
  log = console,
}) => {
  const server = new McpServer(
    { name: "aquakart", title: "Aquakart", version: "1.0.0" },
    {
      instructions:
        "Aquakart blogs, Instagram, product catalogue and coupons. Before creating any branded image, call aquakart_get_brand_assets: it returns the official Aquakart logo files (original for light backgrounds, white for dark) to use as references, plus the logo rules; never redraw or alter the logo, and for blog title images prefer generating without a logo and attaching with applyBrandLogo. Blogs: create a draft, upload and attach a title image (or, for a banner in the Aquakart Google Drive folder, call aquakart_import_blog_banner with its Drive file id: no file handling needed), then publish with aquakart_publish_blog. Instagram: upload a creative, then publish it with a caption. Social drafts (social:* scopes): aquakart_create_social_draft saves an UNPUBLISHED Instagram/Facebook post (poster by mediaId or straight from the Aquakart Google Drive folder, plus caption) for staff review in the CRM; verify it with aquakart_get_social_draft. Staff approve posts in the CRM (automatic publishing below is the only exception); aquakart_publish_social_post posts an approved one. Finished Reel videos (social:upload): aquakart_create_reel_upload gives an upload URL for the MP4 (PUT it with curl, resumable; never base64), poll aquakart_get_reel_upload until ready (the server adds the official logo and aquakart.co.in unless the upload says preBranded: true), then aquakart_create_reel_draft puts it in the CRM approval queue. Automatic publishing (social:autopublish, only while switched on in the CRM): publishMode auto_now or auto_scheduled + publishAt on aquakart_create_reel_draft or aquakart_update_social_draft publishes without manual approval; otherwise only staff approve. Destinations: platforms on aquakart_create_reel_draft / aquakart_update_social_draft picks instagram, threads and youtube (YouTube Shorts; the same MP4, any combination; youtube holds its title, description, tags, category, language, privacy and disclosures); check aquakart_get_social_connections first. Each destination has its own status and link in aquakart_get_social_draft (youtube.url); a failed YouTube upload is retried with aquakart_retry_youtube and never republishes Instagram or Threads. Products: upload images with aquakart_upload_image, then aquakart_create_product with their mediaIds (products go live immediately). Coupons: aquakart_create_coupon saves a draft unless status is active. Categories/subcategories: list, create, update, delete (deletes are refused while anything uses them). Page SEO: list/get/create/update (set active false to switch a page off); aquakart_get_seo_readiness reports which pages need SEO work. Invoices (separate invoices:* scopes): aquakart_audit_invoices only creates suggested actions and never changes invoices; review them with aquakart_get_invoice_action and apply one only after explicit admin approval with aquakart_execute_invoice_action (fills a missing address only; duplicates always need manual accounting review). Sales statistics (insights:read): aquakart_sales_insights returns verified totals by product and locality without customer details; never present few sales as low awareness. Always send an idempotencyKey on writes and reuse it when retrying.",
    },
  );

  // Errors carry their JSON only as text: structuredContent must match the
  // tool's (success) outputSchema, and SDK-based clients reject a result
  // whose structuredContent doesn't, hiding the real error code.
  const reply = (body, isError = false, meta) => ({
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(body) }],
    ...(isError ? {} : { structuredContent: body }),
    ...(meta ? { _meta: meta } : {}),
  });

  const register = (
    name,
    { title, description, scopes, input, output, annotations, meta = {} },
    handler,
  ) => {
    TOOL_SCOPES[name] = scopes;
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: input,
        outputSchema: output,
        annotations,
        _meta: { securitySchemes: [{ type: "oauth2", scopes }], ...meta },
      },
      async (args) => {
        const started = Date.now();
        const missing = scopes.filter((scope) => !auth.scopes.includes(scope));
        let body;
        let isError = false;
        let meta2;
        if (missing.length) {
          isError = true;
          body = {
            ok: false,
            error: {
              code: "INSUFFICIENT_SCOPE",
              message: `This connection lacks ${missing.join(", ")}; reconnect and grant it`,
              details: { missing },
            },
            correlationId,
          };
          meta2 = {
            "mcp/www_authenticate": [
              `Bearer error="insufficient_scope", error_description="Requires ${missing.join(" ")}", scope="${[...new Set([...auth.scopes, ...missing])].join(" ")}", resource_metadata="${resourceMetadataUrl}"`,
            ],
          };
        } else {
          try {
            body = {
              ok: true,
              ...(await handler(args, { auth, correlationId })),
              correlationId,
            };
          } catch (caught) {
            const error = toBlogToolError(caught);
            isError = true;
            body = {
              ok: false,
              error: {
                code: error.code,
                message: error.message,
                ...(error.details !== undefined
                  ? { details: error.details }
                  : {}),
                ...(caught?.retryable !== undefined ||
                error.retryable !== undefined
                  ? { retryable: Boolean(caught?.retryable ?? error.retryable) }
                  : {}),
              },
              ...(caught?.operationId
                ? { operationId: caught.operationId }
                : {}),
              correlationId,
            };
            if (error.code === "INTERNAL_ERROR" && caught !== error) {
              log.error(`MCP tool ${name} failed:`, caught?.message || caught);
            }
          }
        }
        // Last line of defence for every client (ChatGPT, Claude, ...): a
        // result that doesn't match the tool's outputSchema would otherwise
        // surface as a protocol error (-32602) that hides what happened.
        // Report it as a normal tool error naming the offending fields.
        if (!isError && output) {
          const check = output.safeParse(body);
          if (!check.success) {
            const fields = [
              ...new Set(
                check.error.issues.map((issue) => issue.path.join(".")),
              ),
            ].slice(0, 20);
            log.error(`MCP tool ${name} produced invalid output:`, fields);
            isError = true;
            body = {
              ok: false,
              error: {
                code: "OUTPUT_INVALID",
                message: body.operationId
                  ? "The action completed but its result could not be formatted; read the record again before retrying"
                  : "Stored data for this result has unexpected values; staff need to correct the listed fields",
                details: { fields },
                retryable: false,
              },
              ...(body.operationId ? { operationId: body.operationId } : {}),
              correlationId,
            };
          }
        }
        // Structured audit line: identity, tool, result. No arguments/tokens.
        log.log(
          JSON.stringify({
            event: "mcp.tool",
            tool: name,
            clientId: auth.clientId,
            adminUser: auth.adminUserId,
            correlationId,
            ok: !isError,
            code: isError ? body.error.code : undefined,
            operationId: body.operationId,
            replayed: body.replayed,
            durationMs: Date.now() - started,
          }),
        );
        return reply(body, isError, meta2);
      },
    );
  };

  // ---- Brand ---------------------------------------------------------
  // Any signed-in connection may read the public logo files: no scope.
  register(
    "aquakart_get_brand_assets",
    {
      title: "Get Aquakart logo and brand rules",
      description:
        "Official Aquakart logo files (PNG; original for light backgrounds, white for dark) to use as references when creating images, plus the rules for using them and how to apply the exact logo with aquakart_attach_image. Call this before generating any branded image.",
      scopes: [],
      input: z.strictObject({}),
      output: envelope({
        brand: z.object({
          name: z.string(),
          logos: z.array(
            z.object({
              variant: z.enum(["original", "white"]),
              url: z.string(),
              previewUrl: z.string(),
              format: z.string(),
              useOn: z.string(),
            }),
          ),
          overlay: z.object({ available: z.boolean(), howTo: z.string() }),
          rules: z.array(z.string()),
        }),
      }),
      annotations: READ,
    },
    () => blogTools.getBrandAssets(),
  );

  // ---- Blogs ---------------------------------------------------------
  register(
    "aquakart_list_blogs",
    {
      title: "List blogs",
      description:
        "List Aquakart blogs (drafts and published) with title, slug, status and public URL. Newest first.",
      scopes: [MCP_SCOPES.read],
      input: z.strictObject({
        status: z.enum(["draft", "published", "all"]).optional(),
        query: z
          .string()
          .max(100)
          .optional()
          .describe("Case-insensitive title search"),
        page: z.number().int().min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      output: envelope({
        blogs: z.array(blogSummary),
        page: z.number(),
        limit: z.number(),
        total: z.number(),
      }),
      annotations: READ,
    },
    (args) => blogTools.listBlogs(args),
  );
  register(
    "aquakart_get_blog",
    {
      title: "Get blog",
      description:
        "Get one blog's full article (HTML), SEO fields, references, images and revision by blogId or slug.",
      scopes: [MCP_SCOPES.read],
      input: lookupInput,
      output: envelope({ blog: blogFull }),
      annotations: READ,
    },
    (args) => blogTools.getBlog(args),
  );
  register(
    "aquakart_get_blog_status",
    {
      title: "Get blog status",
      description:
        "Publication status, revision, public URL and whether the storefront serves this blog for its slug.",
      scopes: [MCP_SCOPES.read],
      input: lookupInput,
      output: envelope({
        blogId: z.string(),
        title: z.string(),
        slug: z.string().nullable(),
        status: z.enum(["draft", "published"]),
        publishedAt: z.string().nullable(),
        revision: z.string(),
        hasTitleImage: z.boolean(),
        publicUrl: z.string().nullable(),
        visibleOnStorefront: z.boolean(),
      }),
      annotations: READ,
    },
    (args) => blogTools.getBlogStatus(args),
  );
  register(
    "aquakart_create_blog",
    {
      title: "Create blog draft",
      description:
        "Save a new SEO article as a DRAFT (never published by this tool). HTML is sanitized to an allowlist (p, h2-h4, lists, tables, links, emphasis; no images/scripts/styles). Rejects duplicate content, duplicate titles and taken slugs.",
      scopes: [MCP_SCOPES.write],
      input: z.strictObject({
        idempotencyKey,
        title: z.string().min(10).max(120),
        slug: z
          .string()
          .regex(SLUG)
          .max(80)
          .optional()
          .describe("lowercase-hyphenated; derived from the title if omitted"),
        description: z
          .string()
          .min(1)
          .max(200000)
          .describe("Full article as HTML"),
        ...optionalShape(contentFields),
        modelUsed: z.string().max(100).optional(),
      }),
      output: envelope(
        { blog: blogSummary, warnings: z.array(z.string()) },
        true,
      ),
      annotations: WRITE,
    },
    (args, ctx) => blogTools.createBlog(args, ctx),
  );
  register(
    "aquakart_update_blog",
    {
      title: "Update blog draft",
      description:
        "Edit fields of an existing DRAFT. Omitted fields stay unchanged; images are never changed here (use aquakart_attach_image). Published blogs cannot be edited.",
      scopes: [MCP_SCOPES.write],
      input: z.strictObject({
        idempotencyKey,
        blogId: objectId,
        expectedRevision,
        title: z.string().min(10).max(120).optional(),
        slug: z.string().regex(SLUG).max(80).optional(),
        description: z.string().min(1).max(200000).optional(),
        ...Object.fromEntries(
          Object.entries(contentFields).map(([key, schema]) => [
            key,
            (schema.nullable ? schema.nullable() : schema).optional(),
          ]),
        ),
      }),
      output: envelope({ blog: blogSummary }, true),
      annotations: WRITE,
    },
    (args, ctx) => blogTools.updateBlog(args, ctx),
  );
  register(
    "aquakart_upload_image",
    {
      title: "Upload blog image",
      description:
        "Upload a JPEG/PNG/WebP image (verified from its bytes, max 5 MB) to Aquakart's image storage. Identical images are de-duplicated. Returns a mediaId for aquakart_attach_image (blog title image) or aquakart_create_product (product photos).",
      scopes: [MCP_SCOPES.upload],
      input: imageInput(),
      output: envelope(
        {
          media: z.object({
            mediaId: z.string(),
            publicId: z.string(),
            secure_url: z.string(),
            format: z.string().nullable().optional(),
            bytes: z.number().nullable().optional(),
            width: z.number().nullable(),
            height: z.number().nullable(),
          }),
          deduplicated: z.boolean(),
        },
        true,
      ),
      annotations: WRITE,
      meta: { "openai/fileParams": ["image"] },
    },
    (args, ctx) => blogTools.uploadImage(args, ctx),
  );
  const mediaShape = z.object({
    mediaId: z.string(),
    publicId: z.string(),
    secure_url: z.string(),
    format: z.string().nullable().optional(),
    bytes: z.number().nullable().optional(),
    width: z.number().nullable(),
    height: z.number().nullable(),
  });
  register(
    "aquakart_create_image_upload",
    {
      title: "Create image upload URL",
      description:
        'Best way to upload a local image file (e.g. a generated banner PNG) without base64: returns a one-time uploadUrl. PUT the raw file bytes to it from a shell, e.g. `curl --fail -sS -T banner.png "<uploadUrl>"` (no Authorization header; JPEG/PNG/WebP, checked from the bytes, max 5 MB; expires in about 10 minutes). Then call aquakart_get_image_upload for the mediaId and attach it with aquakart_attach_image. Never invent image URLs.',
      scopes: [MCP_SCOPES.upload],
      input: z.strictObject({}),
      output: envelope({
        upload: z.object({
          uploadId: z.string(),
          uploadUrl: z.string(),
          method: z.literal("PUT"),
          expiresAt: z.string(),
          maxBytes: z.number(),
          acceptedTypes: z.array(z.string()),
        }),
        instructions: z.string(),
      }),
      annotations: WRITE,
    },
    (args, ctx) => blogTools.createImageUpload(args, ctx),
  );
  register(
    "aquakart_get_image_upload",
    {
      title: "Get image upload status",
      description:
        "Status of an upload URL from aquakart_create_image_upload: pending, processing, uploaded (with media.mediaId to pass to aquakart_attach_image), or expired. lastError explains a rejected file (the URL stays usable until it expires).",
      scopes: [MCP_SCOPES.upload],
      input: z.strictObject({ uploadId: objectId }),
      output: envelope({
        upload: z.object({
          uploadId: z.string(),
          status: z.enum([
            "pending",
            "processing",
            "uploaded",
            "failed",
            "expired",
          ]),
          expiresAt: z.string(),
          uploadedAt: z.string().nullable(),
          lastError: z
            .object({ code: z.string(), message: z.string() })
            .nullable(),
        }),
        media: mediaShape.nullable(),
        deduplicated: z.boolean().nullable(),
      }),
      annotations: READ,
    },
    (args, ctx) => blogTools.getImageUpload(args, ctx),
  );
  register(
    "aquakart_attach_image",
    {
      title: "Attach title image",
      description:
        "Set an uploaded image (mediaId) as a blog's title (banner) image, replacing the previous one, with optional altText. The stored official Aquakart logo file is overlaid server-side by default (original proportions and colours, never AI-drawn), bottom-right; logoVariant 'white' suits dark images. Pass applyBrandLogo: false only when the image already contains the authentic logo file. Live blogs also need blogs:publish.",
      scopes: [MCP_SCOPES.write],
      input: z.strictObject({
        idempotencyKey,
        blogId: objectId,
        mediaId: objectId,
        applyBrandLogo: z.boolean().optional(),
        altText: z
          .string()
          .max(200)
          .optional()
          .describe("Banner alt text; omitted keeps the current alt text"),
        logoVariant: z
          .enum(["original", "white"])
          .optional()
          .describe(
            "Logo for the overlay: original (light images, default) or white (dark images)",
          ),
        expectedRevision,
      }),
      output: envelope(
        {
          blog: blogSummary,
          titleImage: media,
          titleImageAlt: z.string(),
          logoApplied: z
            .boolean()
            .describe(
              "True when the server composited the official logo onto the banner",
            ),
        },
        true,
      ),
      annotations: WRITE,
    },
    (args, ctx) => blogTools.attachImage(args, ctx),
  );
  register(
    "aquakart_import_blog_banner",
    {
      title: "Import blog banner from Google Drive",
      description:
        "One call to set a DRAFT's banner from a file in the Aquakart Google Drive banner folder: the server reads the file with its own Drive account (no download, curl or upload on your side), checks the real bytes (JPEG/PNG/WebP, size and dimensions), stores it, overlays the official logo per logoMode, attaches it and reads the blog back. Pass the Drive file id (from a Drive link /file/d/<id>/). Refuses to replace an existing banner unless replaceExisting is true. Importing the same file version again returns alreadyAttached: true. Never publishes.",
      scopes: [MCP_SCOPES.write, MCP_SCOPES.upload],
      input: z.strictObject({
        idempotencyKey: idempotencyKey
          .optional()
          .describe(
            "Optional. Without it the server derives one from blogId, file id, file version and options, so an identical retry is a replay.",
          ),
        blogId: objectId,
        source: z
          .strictObject({
            type: z.literal("google_drive"),
            fileId: z
              .string()
              .regex(DRIVE_FILE_ID, "must be a Google Drive file id")
              .describe(
                "Drive file id, e.g. the <id> in drive.google.com/file/d/<id>/view",
              ),
          })
          .describe("Where the banner comes from"),
        expectedRevision,
        logoMode: z
          .enum(["auto", "original", "white", "none"])
          .optional()
          .describe(
            "auto (default): use the Drive file's aquakartLogo property (present = already has the logo, original, white), otherwise the original logo. original/white force that overlay; none adds no logo.",
          ),
        replaceExisting: z
          .boolean()
          .optional()
          .describe("Must be true to replace a banner the draft already has"),
        altText: z
          .string()
          .max(200)
          .optional()
          .describe("Banner alt text; omitted keeps the current alt text"),
      }),
      output: envelope(
        {
          blogId: z.string(),
          mediaId: z.string(),
          imageUrl: z
            .string()
            .nullable()
            .describe("Final banner URL (with the logo overlay if applied)"),
          originalImageUrl: z.string(),
          revision: z.string(),
          blog: blogSummary,
          titleImageAlt: z.string(),
          image: z.object({
            format: z.string().nullable(),
            width: z.number().nullable(),
            height: z.number().nullable(),
            bytes: z.number().nullable(),
          }),
          source: z.object({
            type: z.literal("google_drive"),
            fileId: z.string(),
            name: z.string(),
            version: z.string(),
          }),
          logo: z.object({
            applied: z.boolean(),
            variant: z.enum(["original", "white"]).nullable(),
            decidedBy: z.enum([
              "caller",
              "drive-metadata",
              "default",
              "existing",
            ]),
          }),
          alreadyAttached: z.boolean(),
          deduplicated: z.boolean(),
          verification: z.object({
            status: z.enum(["verified", "mismatch"]),
            hasTitleImage: z.boolean(),
            titleImageCount: z.number(),
            matchesImportedMedia: z.boolean(),
          }),
        },
        true,
      ),
      annotations: { ...WRITE, openWorldHint: true },
    },
    (args, ctx) => blogTools.importBlogBanner(args, ctx),
  );
  register(
    "aquakart_publish_blog",
    {
      title: "Publish blog",
      description:
        "Publish a reviewed DRAFT to the live Aquakart website after quality checks (word count, meta description, title image, unique slug). Repeating it on a published blog changes nothing.",
      scopes: [MCP_SCOPES.publish],
      input: z.strictObject({
        idempotencyKey,
        blogId: objectId,
        expectedRevision,
      }),
      output: envelope(
        {
          blog: blogSummary,
          alreadyPublished: z.boolean(),
          publicUrl: z.string(),
          visibleOnStorefront: z.boolean(),
        },
        true,
      ),
      annotations: { ...WRITE, openWorldHint: true },
    },
    (args, ctx) => blogTools.publishBlog(args, ctx),
  );

  // ---- Instagram -----------------------------------------------------
  register(
    "aquakart_upload_instagram_image",
    {
      title: "Upload Instagram creative",
      description:
        "Upload a creative (JPEG/PNG/WebP, max 8 MB, at least 320 px wide, aspect 4:5 to 1.91:1) to temporary storage (aquakart/instagram-temp/). It is deleted automatically after verified publication. Returns an assetId.",
      scopes: [MCP_SCOPES.igUpload],
      input: imageInput(),
      output: envelope({ asset: igAsset, deduplicated: z.boolean() }, true),
      annotations: WRITE,
      meta: { "openai/fileParams": ["image"] },
    },
    (args, ctx) => instagramTools.uploadInstagramImage(args, ctx),
  );
  register(
    "aquakart_publish_instagram",
    {
      title: "Publish to Instagram",
      description:
        "Post an uploaded creative with a caption to the Aquakart Instagram account via Meta's official API, then verify it. Never posts the same asset twice; if the outcome is uncertain it reconciles with Meta instead of re-posting. Returns the media id and permalink.",
      scopes: [MCP_SCOPES.igPublish],
      input: z.strictObject({
        idempotencyKey,
        assetId: z.string().regex(/^iga_[0-9a-f-]{36}$/),
        caption: z.string().min(1).max(2200),
        altText: z.string().max(1000).optional(),
      }),
      output: envelope({ asset: igAsset, alreadyPublished: z.boolean() }, true),
      annotations: { ...WRITE, openWorldHint: true },
    },
    (args, ctx) => instagramTools.publishInstagram(args, ctx),
  );
  register(
    "aquakart_get_instagram_status",
    {
      title: "Get Instagram status",
      description:
        "Current lifecycle status of an Instagram asset: publication, media id, permalink and temporary-image cleanup.",
      scopes: [MCP_SCOPES.igRead],
      input: z.strictObject({
        assetId: z.string().regex(/^iga_[0-9a-f-]{36}$/),
      }),
      output: envelope({ asset: igAsset }),
      annotations: READ,
    },
    (args) => instagramTools.getInstagramStatus(args),
  );
  register(
    "aquakart_list_instagram_posts",
    {
      title: "List Instagram posts",
      description:
        "Recorded Instagram uploads and posts, newest first, optionally filtered by status.",
      scopes: [MCP_SCOPES.igRead],
      input: z.strictObject({
        status: z
          .enum([
            "UPLOADED",
            "CONTAINER_CREATED",
            "PROCESSING",
            "READY",
            "PUBLISHING",
            "PUBLISH_UNCERTAIN",
            "PUBLISHED_VERIFIED",
            "CLEANUP_PENDING",
            "CLEANED",
            "FAILED",
          ])
          .optional(),
        page: z.number().int().min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      output: envelope({
        assets: z.array(igAsset),
        page: z.number(),
        limit: z.number(),
        total: z.number(),
      }),
      annotations: READ,
    },
    (args) => instagramTools.listInstagramPosts(args),
  );
  register(
    "aquakart_cleanup_instagram_asset",
    {
      title: "Delete temporary Instagram image",
      description:
        "Delete an asset's temporary image now. Allowed only after verified publication or for an upload that was never sent to Instagram; uncertain or in-flight posts are refused. Only touches aquakart/instagram-temp/.",
      scopes: [MCP_SCOPES.igCleanup],
      input: z.strictObject({
        idempotencyKey,
        assetId: z.string().regex(/^iga_[0-9a-f-]{36}$/),
      }),
      output: envelope(
        { asset: igAsset, cleaned: z.boolean(), alreadyCleaned: z.boolean() },
        true,
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
        idempotentHint: true,
      },
    },
    (args, ctx) => instagramTools.cleanupInstagramAsset(args, ctx),
  );

  if (catalogTools) registerCatalogTools(register, catalogTools);
  if (taxonomySeoTools) registerTaxonomySeoTools(register, taxonomySeoTools);
  if (invoiceAuditTools && invoiceActionTools)
    registerInvoiceTools(register, { invoiceAuditTools, invoiceActionTools });
  if (insightTools) registerInsightTools(register, insightTools);
  if (socialTools) registerSocialTools(register, socialTools);
  if (socialTools && reelUploadTools)
    registerReelUploadTools(register, reelUploadTools, socialTools);

  return server;
};
