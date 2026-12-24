import * as z from "zod";
import { MCP_SCOPES } from "./config.js";
import { IDEMPOTENCY_KEY, OBJECT_ID } from "../../validators/mcp/blog.js";
import {
  PLATFORM_ENUM,
  socialPostShape,
  youtubeMetaInput,
} from "./socialSchemas.js";

// MCP tools for finished Reel videos made outside Aquakart
// (reelUploadTools.js, socialTools.createReelDraft). The MP4 never travels
// in tool arguments: aquakart_create_reel_upload returns a URL the client
// PUTs the file to (resumable). Least privilege: social:upload for the
// file, social:write for the draft. Publishing without approval needs
// publishMode auto_* plus social:autopublish and the CRM master switch.

const objectId = z.string().regex(OBJECT_ID, "must be a 24-character id");
const idempotencyKey = z
  .string()
  .regex(IDEMPOTENCY_KEY, "8-128 letters, digits, '.', '_', ':' or '-'");
const envelope = (shape) =>
  z.object({ ok: z.literal(true), correlationId: z.string(), ...shape });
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

export const reelUploadShape = z.object({
  uploadId: z.string(),
  status: z.enum([
    "pending",
    "receiving",
    "received",
    "processing",
    "ready",
    "failed",
  ]),
  expired: z.boolean(),
  expiresAt: z.string().nullable(),
  expectedBytes: z.number(),
  receivedBytes: z.number(),
  fileName: z.string().nullable(),
  sha256: z.string().nullable(),
  attempts: z.number(),
  validation: z
    .object({
      ok: z.boolean(),
      problems: z.array(z.string()),
      source: z.looseObject({}).nullable(),
      output: z.looseObject({}).nullable(),
      audio: z.string().nullable(),
      checkedAt: z.string().nullable(),
    })
    .nullable(),
  branding: z
    .object({
      logoUrl: z.string().nullable(),
      variant: z.string().nullable(),
      domain: z.string().nullable(),
      placement: z.looseObject({}).nullable(),
      appliedAt: z.string().nullable(),
    })
    .nullable(),
  preBranded: z.boolean(),
  overlay: z
    .object({
      enabled: z.boolean(),
      available: z.boolean(),
      keptAsUploaded: z.boolean(),
      error: z
        .object({
          variant: z.string().nullable().optional(),
          code: z.string(),
          message: z.string().nullable().optional(),
        })
        .nullable(),
    })
    .nullable(),
  preview: z
    .object({
      videoUrl: z.string(),
      posterUrl: z.string().nullable(),
      durationSec: z.number().nullable(),
      width: z.number().nullable(),
      height: z.number().nullable(),
      hasAudio: z.boolean(),
      bytes: z.number().nullable(),
    })
    .nullable(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      problems: z.array(z.string()),
      retryable: z.boolean(),
    })
    .nullable(),
  postId: z.string().nullable(),
  next: z.string(),
});

export const registerReelUploadTools = (
  register,
  reelUploadTools,
  socialTools,
) => {
  register(
    "aquakart_create_reel_upload",
    {
      title: "Create Reel video upload",
      description:
        "Start sending a FINISHED vertical Reel video (MP4, H.264, 9:16, ideally 1080x1920 30 fps with AAC 48 kHz audio or silent; animation, voice-over, subtitles, music and sound effects are kept as they are). Returns a short-lived uploadUrl: PUT the raw MP4 bytes to it outside MCP (curl; no base64, no Authorization header, never log the URL). Interrupted? HEAD the URL for Upload-Offset and PUT the rest with a Content-Range header (the returned instructions have the exact commands). Calling again with the same idempotencyKey gives a fresh URL for the same upload (bytes kept) or its status when it is already in. After the last byte the server checks the video and stores it. Branding: if the video already carries the official Aquakart logo (made from the real logo file from aquakart_get_brand_assets, never AI-drawn), pass preBranded: true and it is kept exactly as uploaded when it already meets the Reels checks (else re-encoded without adding anything); otherwise the server adds the official logo and aquakart.co.in. Staff can switch that overlay on or off in the CRM. Poll aquakart_get_reel_upload until ready, then call aquakart_create_reel_draft. To replace the video of an imported Reel, pass replacesPostId and then aquakart_update_social_draft { reelUploadId }.",
      scopes: [MCP_SCOPES.socialUpload],
      input: z.strictObject({
        idempotencyKey: idempotencyKey.describe(
          "One key per video file. Reuse it to resume or to get a new URL; a different file needs a new key.",
        ),
        bytes: z
          .number()
          .int()
          .min(1)
          .describe("Exact size of the MP4 file in bytes"),
        sha256: z
          .string()
          .regex(/^[a-fA-F0-9]{64}$/)
          .optional()
          .describe(
            "SHA-256 of the file (hex). Recommended: the server discards a transfer that doesn't match.",
          ),
        fileName: z.string().max(200).optional(),
        preBranded: z
          .boolean()
          .optional()
          .describe(
            "true when the video already shows the official Aquakart logo: no logo or website overlay is added (the CRM overlay starts off). Default false: the server adds the official logo + aquakart.co.in. Part of the upload's identity: changing it needs a new idempotencyKey.",
          ),
        replacesPostId: objectId
          .optional()
          .describe(
            "Only to replace the video of a Reel imported earlier (its postId)",
          ),
      }),
      output: envelope({
        upload: reelUploadShape.extend({
          uploadUrl: z.string().nullable(),
          method: z.literal("PUT").optional(),
          maxBytes: z.number().optional(),
          acceptedTypes: z.array(z.string()).optional(),
        }),
        replayed: z.boolean(),
        instructions: z.string(),
      }),
      annotations: WRITE,
    },
    (args, ctx) => reelUploadTools.createReelUpload(args, ctx),
  );

  register(
    "aquakart_get_reel_upload",
    {
      title: "Get Reel video upload",
      description:
        "Status of a Reel video upload: pending, receiving (receivedBytes of expectedBytes; resume from there), received / processing (the server is checking it and making its versions), ready (preview.videoUrl is the video that will be published: check it, then call aquakart_create_reel_draft; overlay says whether the server's logo overlay is on it, whether the file was kept exactly as uploaded, and whether staff can switch the overlay) or failed (error.problems says what to fix; make a new upload). Poll every 10-20 s while processing.",
      scopes: [MCP_SCOPES.socialUpload],
      input: z.strictObject({ uploadId: objectId }),
      output: envelope({ upload: reelUploadShape }),
      annotations: READ,
    },
    (args, ctx) => reelUploadTools.getReelUpload(args, ctx),
  );

  register(
    "aquakart_create_reel_draft",
    {
      title: "Create Reel draft from uploaded video",
      description:
        "Create a Reel post from a ready upload (aquakart_get_reel_upload status ready). The video is used as it is (never re-rendered) with its cover frame. platforms chooses Instagram, Threads and/or YouTube Shorts (the same MP4 for all; youtube gives its YouTube metadata; each destination publishes and fails on its own). publishMode: manual (default) puts it in the CRM approval queue unpublished: staff review, edit the caption, approve and publish or schedule it. auto_now / auto_scheduled (with publishAt) publish it WITHOUT manual approval through the normal Instagram (plus Threads when chosen) publishing: needs the social:autopublish scope and automatic publishing switched on in the CRM, checked before anything is created (AUTO_PUBLISH_DISABLED / INSUFFICIENT_SCOPE). If the post itself can't be published automatically, the draft is still created for review and publishMode.applied is false with the reason. Safe to retry: the same idempotencyKey, the same upload or the same video file returns the existing post (alreadyExists: true), never a second post. Read it back with aquakart_get_social_draft (publishSchedule, publishing and log show progress).",
      scopes: [MCP_SCOPES.socialWrite, MCP_SCOPES.socialUpload],
      input: z.strictObject({
        idempotencyKey: idempotencyKey.describe(
          "Unique per draft. Reuse the SAME key when retrying after a timeout.",
        ),
        uploadId: objectId,
        title: z
          .string()
          .min(3)
          .max(150)
          .describe("Internal title shown to reviewers"),
        caption: z
          .string()
          .min(1)
          .max(2200)
          .describe(
            "Caption with hashtags (Instagram: max 2,200 characters, 30 hashtags, 20 @mentions)",
          ),
        category: z
          .string()
          .max(60)
          .optional()
          .describe("Content category, e.g. product, education, festival"),
        language: z
          .string()
          .max(20)
          .optional()
          .describe("Language of the voice-over/subtitles, e.g. en, te, hi"),
        scheduledFor: z
          .string()
          .datetime({ offset: true })
          .optional()
          .describe(
            "Preferred posting time (ISO) shown to reviewers. Informational: it never publishes anything (use publishMode auto_scheduled + publishAt for that).",
          ),
        publishMode: z
          .enum(["manual", "auto_now", "auto_scheduled"])
          .optional()
          .describe(
            "manual (default): CRM approval. auto_now: publish now without approval. auto_scheduled: publish at publishAt without approval. auto_* need social:autopublish and the CRM master switch.",
          ),
        publishAt: z
          .string()
          .datetime({ offset: true })
          .optional()
          .describe(
            "For auto_scheduled: when to publish (ISO with offset, 1 minute to 60 days ahead)",
          ),
        threads: z
          .boolean()
          .optional()
          .describe(
            "Also post to Threads when it is published (default: the CRM setting)",
          ),
        shareToFeed: z
          .boolean()
          .optional()
          .describe("Also show the Reel in the profile grid (default true)"),
        notes: z
          .string()
          .max(1000)
          .optional()
          .describe("Note for reviewers; never posted"),
        platforms: z
          .array(PLATFORM_ENUM)
          .min(1)
          .max(4)
          .optional()
          .describe(
            'Default ["instagram"] (["instagram","youtube"] when youtube is given). Any combination of instagram, threads, youtube: the same MP4 goes to each; leaving instagram out skips it. Check aquakart_get_social_connections first.',
          ),
        youtube: youtubeMetaInput
          .optional()
          .describe(
            "YouTube Shorts metadata: title (≤100), description, tags, categoryId, language/audioLanguage (te), privacy (default private), madeForKids, containsSyntheticMedia",
          ),
      }),
      output: envelope({
        post: socialPostShape,
        alreadyExists: z.boolean(),
        // null for manual; applied false (with code/message) when the draft
        // was created but couldn't be published automatically.
        publishMode: z
          .object({
            applied: z.boolean(),
            code: z.string().optional(),
            message: z.string().optional(),
            details: z.unknown().optional(),
          })
          .nullable()
          .optional(),
        operationId: z.string(),
        replayed: z.boolean(),
      }),
      // With publishMode auto_* it posts to Instagram/Threads.
      annotations: { ...WRITE, openWorldHint: true },
    },
    (args, ctx) => socialTools.createReelDraft(args, ctx),
  );
};
