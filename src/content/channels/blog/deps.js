import { cloudinaryUploader } from "../../../services/mcp/store.js";
import { downloadTrustedFile } from "../../../services/mcp/imageInput.js";
import { createClaudeJson } from "../../providers/claude.js";
import { embedTexts } from "../../providers/cloudflare.js";
import { cloudflareImage, geminiImage } from "../../providers/images.js";
import { checkFonts } from "../../lib/banner.js";
import { createDefaultImageService } from "../../images/index.js";
import { ProviderError } from "../../providers/result.js";
import { CONTENT_CLIENT_ID, createBlogRepo } from "./repo.js";

// Production dependencies for the blog stages. Uploads reuse the existing
// Cloudinary uploader (same-bytes public ids, overwrite off, retries), and
// downloads reuse the MCP trusted-download helper (HTTPS, host allow-list,
// size cap). Secrets come from the settings service only.

const TRUSTED_HOSTS = ["res.cloudinary.com"];
const MAX_DOWNLOAD = 10 * 1024 * 1024;
const LOGO_CACHE_MS = 60 * 60 * 1000;

// The pipeline acts on the existing blog tools as its own client with only
// the write and upload scopes (no blogs:publish), and this facade exposes
// four operations: upload, create (always a draft), attach, read.
export const createDraftFacade = (
  blogTools,
  { scopes = ["blogs:write", "media:upload"] } = {},
) => {
  const ctx = (correlationId) => ({
    auth: {
      clientId: CONTENT_CLIENT_ID,
      clientName: "Content automation",
      adminUserId: null,
      scopes,
    },
    correlationId,
  });
  return Object.freeze({
    uploadBanner: ({ buffer, idempotencyKey }) =>
      blogTools.uploadImage(
        { imageBase64: buffer.toString("base64"), idempotencyKey },
        ctx(idempotencyKey),
      ),
    createDraft: (args) => blogTools.createBlog(args, ctx(args.idempotencyKey)),
    attachBanner: (args) =>
      blogTools.attachImage(args, ctx(args.idempotencyKey)),
    getDraft: (blogId) => blogTools.getBlog({ blogId }),
  });
};

// Built on first use from the app's MCP services (same instance the MCP
// routes use), so importing this module stays side-effect free.
const lazyDrafts = () => {
  let facade;
  const get = async () => {
    if (!facade) {
      const { mcpServices } = await import("../../../routes/mcp.js");
      facade = createDraftFacade(mcpServices.blogTools);
    }
    return facade;
  };
  return {
    uploadBanner: async (args) => (await get()).uploadBanner(args),
    createDraft: async (args) => (await get()).createDraft(args),
    attachBanner: async (args) => (await get()).attachBanner(args),
    getDraft: async (blogId) => (await get()).getDraft(blogId),
  };
};

// Banner jobs for PUBLISHED blogs (staff opted in per blog in the CRM).
// The blog tools only let a client change a live blog's image with
// blogs:publish, so this facade carries that scope, but it exposes just
// three operations: upload an image, attach it as the title image, read the
// blog back. It cannot create, publish, unpublish, edit or delete a blog.
export const createLiveImageFacade = (blogTools) => {
  const full = createDraftFacade(blogTools, {
    scopes: ["blogs:write", "media:upload", "blogs:publish"],
  });
  return Object.freeze({
    uploadBanner: full.uploadBanner,
    attachBanner: full.attachBanner,
    getDraft: full.getDraft,
  });
};

const lazyLiveImages = () => {
  let facade;
  const get = async () => {
    if (!facade) {
      const { mcpServices } = await import("../../../routes/mcp.js");
      facade = createLiveImageFacade(mcpServices.blogTools);
    }
    return facade;
  };
  return {
    uploadBanner: async (args) => (await get()).uploadBanner(args),
    attachBanner: async (args) => (await get()).attachBanner(args),
    getDraft: async (blogId) => (await get()).getDraft(blogId),
  };
};

// Instagram square posts: create and read social DRAFTS only, through the
// existing social tools (same rules and duplicate check as the MCP tool).
// There is no review, approve or publish here: staff do that in the CRM.
export const createSocialDraftFacade = (socialTools) => {
  const ctx = (correlationId) => ({
    auth: {
      clientId: CONTENT_CLIENT_ID,
      clientName: "Content automation",
      adminUserId: null,
      scopes: ["social:write", "media:upload"],
    },
    correlationId,
  });
  return Object.freeze({
    // origin (image provider, models, slot job) travels in the context, so
    // MCP clients, which only send args, can never set it.
    // reelArtwork: the poster is 9:16 Reel artwork (made into a Reel next).
    // reelArtworkMediaId: the 9:16 artwork kept with a 4:5 feed poster.
    createDraft: ({ origin, reelArtwork, reelArtworkMediaId, ...args }) =>
      socialTools.createSocialDraft(args, {
        ...ctx(args.idempotencyKey),
        ...(origin ? { origin } : {}),
        ...(reelArtwork === true ? { reelArtwork: true } : {}),
        ...(reelArtworkMediaId ? { reelArtworkMediaId } : {}),
      }),
    getDraft: (postId) => socialTools.getSocialDraft({ postId }),
  });
};

const lazySocial = () => {
  let facade;
  const get = async () => {
    if (!facade) {
      const { mcpServices } = await import("../../../routes/mcp.js");
      facade = createSocialDraftFacade(mcpServices.socialTools);
    }
    return facade;
  };
  return {
    createDraft: async (args) => (await get()).createDraft(args),
    getDraft: async (postId) => (await get()).getDraft(postId),
  };
};

// Social media V2 for automated drafts: turn the draft into a 10 s Reel
// with an auto-picked Audio Library track (or "waiting for audio"), and
// run the Social SEO research. Neither publishes anything.
const lazySocialV2 = () => ({
  prepareReel: async (postId, options) =>
    (await import("../../../social/index.js")).prepareAutomatedReel(
      postId,
      options,
    ),
  research: async (postId) =>
    (
      await (await import("../../../social/index.js")).socialServices()
    ).researchPost(postId),
});

// The slot job an Instagram post is made from, with its stage outputs.
const sourceJobs = {
  async load(key) {
    if (!key) return null;
    const [{ default: Job }, { default: Output }] = await Promise.all([
      import("../../../models/content/contentJob.js"),
      import("../../../models/content/contentOutput.js"),
    ]);
    const job = await Job.findOne({ key: String(key) }).lean();
    if (!job) return null;
    const rows = await Output.find({ job: job._id })
      .select("-data.embedding")
      .lean();
    return {
      job,
      outputs: Object.fromEntries(rows.map((row) => [row.stage, row.data])),
    };
  },
};

// Pictures and scenes made for Instagram recently (photo squares and
// festival greetings), for the duplicate checks. Newest first.
const RECENT_IMAGE_DAYS = 180;
const recentImages = {
  async list({ now = Date.now(), days = RECENT_IMAGE_DAYS, limit = 300 } = {}) {
    const { default: Output } =
      await import("../../../models/content/contentOutput.js");
    const rows = await Output.find({
      stage: "image",
      "data.hash": { $type: "string" },
      savedAt: { $gte: new Date(now - days * 24 * 60 * 60 * 1000) },
    })
      .select("job data.hash data.scene savedAt")
      .sort({ savedAt: -1 })
      .limit(limit)
      .lean();
    return rows.map((row) => ({
      ref: String(row.job),
      hash: row.data?.hash || null,
      scene: row.data?.scene || null,
    }));
  },
};

const toBuffer = (value) =>
  Buffer.isBuffer(value) ? value : value?.buffer || value;

export const createBlogDeps = ({
  getSecret,
  getSettings,
  clock = Date.now,
}) => {
  const logoCache = new Map();
  const download = async (url) => {
    try {
      return toBuffer(
        await downloadTrustedFile(url, {
          trustedHosts: TRUSTED_HOSTS,
          maxBytes: MAX_DOWNLOAD,
          timeoutMs: 30000,
        }),
      );
    } catch (error) {
      throw new ProviderError(
        "cloudinary",
        `Download failed: ${error.message}`,
        {
          code:
            error.code === "UNTRUSTED_IMAGE_SOURCE"
              ? "UNTRUSTED_SOURCE"
              : "DOWNLOAD_FAILED",
          retryable: error.code !== "UNTRUSTED_IMAGE_SOURCE",
        },
      );
    }
  };

  return {
    clock,
    repo: createBlogRepo(),
    claudeJson: createClaudeJson({ getSecret }),
    embed: (model, texts) => embedTexts(getSecret, model, texts),
    images: {
      cloudflare: (options) => cloudflareImage({ getSecret, ...options }),
      gemini: (options) => geminiImage({ getSecret, ...options }),
    },
    // Paid images (OpenAI GPT Image 2.6): ledger, budget, idempotency.
    imageService: createDefaultImageService({ getSecret, getSettings }),
    uploader: cloudinaryUploader,
    download,
    // The official logo file; cached for an hour, never generated.
    async loadLogo(url) {
      const cached = logoCache.get(url);
      if (cached && cached.expires > clock()) return cached.buffer;
      const buffer = await download(url);
      logoCache.set(url, { buffer, expires: clock() + LOGO_CACHE_MS });
      return buffer;
    },
    checkFonts,
    recentImages,
    drafts: lazyDrafts(),
    liveImages: lazyLiveImages(),
    social: lazySocial(),
    socialV2: lazySocialV2(),
    sourceJobs,
  };
};
