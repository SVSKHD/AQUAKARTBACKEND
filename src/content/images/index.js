import { cloudinaryUploader } from "../../services/mcp/store.js";
import { downloadTrustedFile } from "../../services/mcp/imageInput.js";
import { createImageService } from "./service.js";
import { createMongoImageStore } from "./store.js";

// Production wiring of the image service: Mongo ledger, the existing
// Cloudinary uploader and trusted download helper, settings and secrets
// from the content settings service (aqua-env), never process.env.

const toBuffer = (value) =>
  Buffer.isBuffer(value) ? value : value?.buffer || value;

export const createDefaultImageService = ({
  getSettings,
  getSecret,
  log = console,
} = {}) => {
  const settings = getSettings && getSecret ? null : import("../settings.js");
  return createImageService({
    getSettings:
      getSettings ||
      (async () => (await settings).contentSettings.getContentSettings()),
    getSecret:
      getSecret ||
      (async (name) => (await settings).contentSettings.getSecret(name)),
    store: createMongoImageStore(),
    uploader: cloudinaryUploader,
    download: async (url) =>
      toBuffer(
        await downloadTrustedFile(url, {
          trustedHosts: ["res.cloudinary.com"],
          maxBytes: 25 * 1024 * 1024,
          timeoutMs: 30000,
        }),
      ),
    log,
  });
};
