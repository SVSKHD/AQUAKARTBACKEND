import cloudinary from "cloudinary";
import { BlogToolError } from "../../services/mcp/errors.js";

// Cloudinary (the existing media storage) for Reels:
//   aquakart/social-reels/reel_<postId>_<hash16>  rendered MP4s
//   aquakart/social-audio/aud_<random>             Audio Library files
// Audio is uploaded by the CRM straight to Cloudinary with a short-lived
// signature made here (the API secret never leaves the server), then
// registered with the backend, which checks the file before it's listed.
// Cloudinary serves both with HTTPS and HTTP Range support, which the CRM
// player and Meta's video fetch use.

export const REEL_FOLDER = "aquakart/social-reels";
export const AUDIO_FOLDER = "aquakart/social-audio";
export const REEL_PUBLIC_ID =
  /^aquakart\/social-reels\/reel_[a-f0-9]{24}_[a-f0-9]{16}$/;
export const AUDIO_PUBLIC_ID = /^aquakart\/social-audio\/aud_[a-f0-9]{32}$/;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const SIGNATURE_TTL_SECONDS = 15 * 60;

const credentials = () => {
  const { cloud_name, api_key, api_secret } = cloudinary.v2.config();
  if (!cloud_name || !api_key || !api_secret)
    throw new BlogToolError(
      "STORAGE_NOT_CONFIGURED",
      "Cloudinary is not configured on the server",
    );
  return { cloudName: cloud_name, apiKey: api_key, apiSecret: api_secret };
};

const uploadStream = (buffer, options) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.v2.uploader.upload_stream(
      options,
      (error, result) =>
        result ? resolve(result) : reject(error || new Error("Upload failed")),
    );
    stream.end(buffer);
  });

const storageError = (error, what) =>
  error instanceof BlogToolError
    ? error
    : Object.assign(
        new BlogToolError(
          "STORAGE_UNAVAILABLE",
          `Cloudinary could not ${what}: ${String(error?.message || error).slice(0, 200)}`,
        ),
        { retryable: true },
      );

export const cloudinaryReelStorage = {
  async uploadVideo(buffer, { publicId }) {
    if (!REEL_PUBLIC_ID.test(publicId))
      throw new Error(
        "Refusing to upload a Reel outside aquakart/social-reels/",
      );
    try {
      const result = await uploadStream(buffer, {
        resource_type: "video",
        public_id: publicId,
        overwrite: true,
        invalidate: true,
        tags: ["aquakart-social-reel"],
      });
      return {
        publicId: result.public_id,
        url: result.secure_url,
        bytes: result.bytes,
      };
    } catch (error) {
      throw storageError(error, "store the video");
    }
  },

  async destroyVideo(publicId) {
    if (!REEL_PUBLIC_ID.test(publicId)) return { result: "skipped" };
    return cloudinary.v2.uploader.destroy(publicId, {
      resource_type: "video",
      invalidate: true,
    });
  },

  // Fields the browser posts with the file to Cloudinary's upload API.
  audioUploadSignature({ publicId, now = new Date() }) {
    if (!AUDIO_PUBLIC_ID.test(publicId))
      throw new Error(
        "Refusing to sign an upload outside aquakart/social-audio/",
      );
    const { cloudName, apiKey, apiSecret } = credentials();
    const timestamp = Math.floor(now.getTime() / 1000);
    const params = {
      public_id: publicId,
      timestamp,
      tags: "aquakart-social-audio",
    };
    return {
      uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/video/upload`,
      fields: {
        ...params,
        api_key: apiKey,
        signature: cloudinary.v2.utils.api_sign_request(params, apiSecret),
      },
      expiresAt: new Date(
        (timestamp + SIGNATURE_TTL_SECONDS) * 1000,
      ).toISOString(),
    };
  },

  // Server-side upload (audio imported by URL when Aureon isn't usable).
  async uploadAudio(buffer, { publicId }) {
    if (!AUDIO_PUBLIC_ID.test(publicId))
      throw new Error(
        "Refusing to upload audio outside aquakart/social-audio/",
      );
    try {
      const result = await uploadStream(buffer, {
        resource_type: "video",
        public_id: publicId,
        overwrite: false,
        tags: ["aquakart-social-audio"],
      });
      return { publicId: result.public_id, url: result.secure_url };
    } catch (error) {
      throw storageError(error, "store the audio");
    }
  },

  // What Cloudinary stored under an Audio Library id, or null.
  async audioResource(publicId) {
    if (!AUDIO_PUBLIC_ID.test(publicId)) return null;
    try {
      const resource = await cloudinary.v2.api.resource(publicId, {
        resource_type: "video",
      });
      return {
        publicId: resource.public_id,
        url: resource.secure_url,
        bytes: resource.bytes,
        format: resource.format,
        createdAt: resource.created_at,
      };
    } catch (error) {
      if (error?.error?.http_code === 404 || error?.http_code === 404)
        return null;
      throw storageError(error, "read the upload");
    }
  },

  async destroyAudio(publicId) {
    if (!AUDIO_PUBLIC_ID.test(publicId)) return { result: "skipped" };
    return cloudinary.v2.uploader.destroy(publicId, {
      resource_type: "video",
      invalidate: true,
    });
  },
};
