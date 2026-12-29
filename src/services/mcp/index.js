import mongoose from "mongoose";
import { writeAudit } from "../audit.js";
import { loadMcpConfig } from "./config.js";
import { createOperationRunner } from "./operations.js";
import { createBlogTools } from "./blogTools.js";
import { createCatalogTools } from "./catalogTools.js";
import { createTaxonomySeoTools } from "./taxonomySeoTools.js";
import { createInstagramTools } from "./instagramTools.js";
import { createInstagramGraph } from "./instagramGraph.js";
import { createInvoiceAuditTools } from "./invoiceAuditTools.js";
import { createInsightTools } from "./insightTools.js";
import { createInvoiceActionTools } from "./invoiceActionTools.js";
import { mongoInvoiceStore } from "./invoiceStore.js";
import { createOAuthProvider } from "./oauthProvider.js";
import { createGoogleDrive } from "./googleDrive.js";
import { createSocialTools } from "./socialTools.js";
import { createReelUploadTools } from "./reelUploadTools.js";
import { downloadTrustedFile } from "./imageInput.js";
import { cloudinaryUploader, mongoStore } from "./store.js";
import { cloudinaryReelStorage } from "../../social/reels/storage.js";
import { createExternalReelProcessor } from "../../social/reels/externalReel.js";

// Builds the production MCP services from the environment.

const audit = ({
  action,
  adminUserId,
  resourceType,
  resourceId,
  before,
  after,
  metadata,
}) =>
  writeAudit({
    req: { user: { _id: adminUserId } },
    action,
    resourceType,
    resourceId,
    before,
    after,
    metadata,
  });

// The official logo for imported Reels: the file Blog Automation → Settings
// → images.logo uses (white version, as on slide Reels), else the default
// official file. Always downloaded from Aquakart's Cloudinary, never made.
const logoCache = new Map();
export const loadBrandLogo = async (config) => {
  const { contentSettings } = await import("../../content/settings.js");
  const logo =
    (await contentSettings.getContentSettings().catch(() => ({})))?.images
      ?.logo || {};
  const url = logo.whiteUrl || config.brand.logoWhiteUrl;
  const cached = logoCache.get(url);
  if (cached && cached.expires > Date.now())
    return { ...cached.value, widthPercent: logo.widthPercent || 16 };
  let buffer;
  try {
    buffer = await downloadTrustedFile(url, {
      trustedHosts: ["res.cloudinary.com"],
      maxBytes: 5 * 1024 * 1024,
      timeoutMs: 30000,
    });
  } catch (error) {
    throw Object.assign(
      new Error(
        `The Aquakart logo could not be downloaded: ${error?.message || error}`,
      ),
      { code: "BRANDING_UNAVAILABLE" },
    );
  }
  const value = { buffer, url, variant: "white" };
  logoCache.set(url, { value, expires: Date.now() + 3600 * 1000 });
  return { ...value, widthPercent: logo.widthPercent || 16 };
};

export const buildMcpServices = (env = process.env) => {
  const config = loadMcpConfig(env);
  const runOperation = createOperationRunner({
    store: mongoStore,
    lockMs: config.operationLockMs,
  });
  const drive = createGoogleDrive(config.drive);
  const blogTools = createBlogTools({
    store: mongoStore,
    uploader: cloudinaryUploader,
    drive,
    runOperation,
    config,
    audit,
  });
  const instagramTools = createInstagramTools({
    store: mongoStore,
    uploader: cloudinaryUploader,
    graph: createInstagramGraph(config.instagram),
    runOperation,
    config,
    audit,
  });
  // Finished Reel videos from MCP clients (docs/MCP_REEL_IMPORT.md).
  const reelUploadTools = createReelUploadTools({
    store: mongoStore,
    config,
    storage: cloudinaryReelStorage,
    processor: createExternalReelProcessor(),
    loadBrandLogo: () => loadBrandLogo(config),
    storePoster: async ({ buffer, sha256, upload }) => {
      const { media } = await blogTools.storeImage(
        {
          buffer,
          sha256,
          type: { format: "jpg", mime: "image/jpeg" },
          source: "upload-url",
        },
        { clientId: upload.clientId, adminUserId: upload.adminUser },
        { operationId: `reel-upload:${upload._id}`, correlationId: null },
      );
      return {
        mediaId: media.mediaId,
        publicId: media.publicId,
        imageUrl: media.secure_url,
        width: media.width,
        height: media.height,
        format: media.format || "jpg",
        bytes: media.bytes || buffer.length,
        sha256,
      };
    },
    audit,
  });
  return {
    config,
    provider: config.enabled ? createOAuthProvider({ config }) : null,
    blogTools,
    instagramTools,
    reelUploadTools,
    socialTools: createSocialTools({
      store: mongoStore,
      blogTools,
      instagramTools,
      drive,
      runOperation,
      config,
      audit,
      reelUploads: reelUploadTools,
      getSettings: async () => {
        const { contentSettings } = await import("../../content/settings.js");
        return contentSettings.getContentSettings();
      },
    }),
    catalogTools: createCatalogTools({
      store: mongoStore,
      runOperation,
      audit,
    }),
    taxonomySeoTools: createTaxonomySeoTools({
      store: mongoStore,
      runOperation,
      audit,
    }),
    insightTools: createInsightTools(),
    invoiceAuditTools: createInvoiceAuditTools({
      store: mongoInvoiceStore,
      config,
    }),
    invoiceActionTools: createInvoiceActionTools({
      store: mongoInvoiceStore,
      runOperation,
      config,
      audit,
    }),
  };
};

// Durable delayed-work loop for Instagram temp-image cleanup (and
// reconciling uncertain publishes). Needed because cleanup must happen
// cleanupAfter minutes after a post, without the MCP client staying
// connected. All state lives in MongoDB (cleanupAfter, leases, attempts),
// so it resumes after restarts and is safe with several instances. It is
// not a schedule: it only acts on records that asked for cleanup.
export const startInstagramCleanupWorker = ({ instagramTools, config }) => {
  const ig = config.instagram;
  if (!config.enabled || !ig.configured || !ig.workerEnabled) return null;
  let timer;
  let stopped = false;
  const loop = async () => {
    try {
      if (mongoose.connection.readyState === 1) {
        const summary = await instagramTools.runMaintenancePass();
        if (
          summary.cleaned ||
          summary.retried ||
          summary.blocked ||
          summary.reconciled
        ) {
          console.log(
            JSON.stringify({ event: "mcp.instagram.maintenance", ...summary }),
          );
        }
      }
    } catch (error) {
      console.error("Instagram cleanup pass failed:", error.message);
    } finally {
      if (!stopped) timer = setTimeout(loop, ig.cleanupPollMs);
    }
  };
  timer = setTimeout(loop, 15000);
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
};
