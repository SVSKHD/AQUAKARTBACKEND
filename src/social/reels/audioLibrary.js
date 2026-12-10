import { createHash, randomBytes } from "node:crypto";
import SocialAudioModel, {
  AUDIO_CATEGORIES,
} from "../../models/socialAudio.js";
import SocialPostModel from "../../models/socialPost.js";
import { BlogToolError } from "../../services/mcp/errors.js";
import { downloadTrustedFile } from "../../services/mcp/imageInput.js";
import { checkAudioProbe } from "./ffmpeg.js";
import {
  AUDIO_FOLDER,
  AUDIO_PUBLIC_ID,
  MAX_AUDIO_BYTES,
  cloudinaryReelStorage,
} from "./storage.js";

// Audio Library: upload (signed, browser → Cloudinary), register (checked
// with ffprobe on the server), list, edit details, remove. Files must be
// commercially licensed; staff confirm that on every upload.

const iso = (value) => (value ? new Date(value).toISOString() : null);
const TEXT_FIELDS = [
  ["title", 120],
  ["artist", 120],
  ["licence", 300],
  ["notes", 500],
];

export const audioView = (audio) =>
  audio
    ? {
        audioId: String(audio._id),
        title: audio.title,
        category: audio.category,
        artist: audio.artist || "",
        licence: audio.licence || "",
        notes: audio.notes || "",
        url: audio.url,
        format: audio.format || null,
        codec: audio.codec || null,
        bytes: audio.bytes ?? null,
        durationSec: audio.durationSec ?? null,
        sampleRate: audio.sampleRate ?? null,
        channels: audio.channels ?? null,
        status: audio.status,
        createdAt: iso(audio.createdAt),
        updatedAt: iso(audio.updatedAt),
      }
    : null;

const cleanDetails = (input, { partial }) => {
  const out = {};
  for (const [key, max] of TEXT_FIELDS) {
    if (input[key] === undefined) continue;
    const value = String(input[key] ?? "").trim();
    if (value.length > max)
      throw new BlogToolError(
        "VALIDATION_FAILED",
        `${key} must be at most ${max} characters`,
        { field: key },
      );
    out[key] = value;
  }
  if (!partial || out.title !== undefined) {
    if (!out.title || out.title.length < 2)
      throw new BlogToolError("VALIDATION_FAILED", "Give the audio a title", {
        field: "title",
      });
  }
  if (input.category !== undefined) {
    if (!AUDIO_CATEGORIES.includes(input.category))
      throw new BlogToolError(
        "VALIDATION_FAILED",
        `category must be one of ${AUDIO_CATEGORIES.join(", ")}`,
        { field: "category" },
      );
    out.category = input.category;
  }
  return out;
};

const FORMAT_HINT = {
  mp3: "mp3",
  wav: "wav",
  aac: "aac",
  m4a: "m4a",
  mp4: "m4a",
};

export const createAudioLibrary = ({
  Audio = SocialAudioModel,
  Post = SocialPostModel,
  storage = cloudinaryReelStorage,
  renderer,
  download = (url) =>
    downloadTrustedFile(url, {
      trustedHosts: ["res.cloudinary.com"],
      maxBytes: MAX_AUDIO_BYTES,
      timeoutMs: 60000,
    }),
  clock = () => new Date(),
  audit = async () => {},
} = {}) => {
  const load = async (audioId) => {
    const audio = /^[a-f0-9]{24}$/i.test(String(audioId || ""))
      ? await Audio.findById(audioId).lean()
      : null;
    if (!audio || audio.status !== "active")
      throw new BlogToolError("AUDIO_NOT_FOUND", "No audio with that id");
    return audio;
  };

  return {
    load,
    categories: AUDIO_CATEGORIES,

    async list({ category, q } = {}) {
      const filter = { status: "active" };
      if (category && AUDIO_CATEGORIES.includes(category))
        filter.category = category;
      if (q)
        filter.title = {
          $regex: String(q)
            .slice(0, 60)
            .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          $options: "i",
        };
      const items = await Audio.find(filter)
        .sort({ createdAt: -1 })
        .limit(200)
        .lean();
      return {
        audio: items.map(audioView),
        categories: AUDIO_CATEGORIES,
        maxBytes: MAX_AUDIO_BYTES,
        formats: ["mp3", "wav", "aac", "m4a"],
      };
    },

    // Step 1: a one-time upload signature for a fresh public id.
    async createUploadSignature() {
      const publicId = `${AUDIO_FOLDER}/aud_${randomBytes(16).toString("hex")}`;
      return {
        publicId,
        maxBytes: MAX_AUDIO_BYTES,
        ...storage.audioUploadSignature({ publicId, now: clock() }),
      };
    },

    // Step 2: the CRM uploaded the file; check it and add it to the library.
    // Calling again with the same publicId returns the same record.
    async register(input, ctx) {
      const publicId = String(input?.publicId || "");
      if (!AUDIO_PUBLIC_ID.test(publicId))
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "publicId is not an Audio Library upload",
          { field: "publicId" },
        );
      if (input.licenceConfirmed !== true)
        throw new BlogToolError(
          "LICENCE_REQUIRED",
          "Confirm the audio is commercially licensed for Aquakart's Instagram",
          { field: "licenceConfirmed" },
        );
      const details = cleanDetails(input, { partial: false });
      const existing = await Audio.findOne({ publicId }).lean();
      if (existing) return { audio: audioView(existing), alreadyExists: true };

      const resource = await storage.audioResource(publicId);
      if (!resource)
        throw new BlogToolError(
          "AUDIO_UPLOAD_NOT_FOUND",
          "The upload wasn't found in storage; upload the file again",
        );
      const reject = async (code, message, details) => {
        await storage.destroyAudio(publicId).catch(() => {});
        throw new BlogToolError(code, message, details);
      };
      if (!resource.bytes || resource.bytes > MAX_AUDIO_BYTES)
        await reject(
          "AUDIO_TOO_LARGE",
          `Audio files can be at most ${Math.round(MAX_AUDIO_BYTES / 1048576)} MB`,
        );
      let buffer;
      try {
        buffer = await download(resource.url);
      } catch (error) {
        if (
          error?.code === "IMAGE_TOO_LARGE" ||
          /too large/i.test(error?.message)
        )
          await reject("AUDIO_TOO_LARGE", "The audio file is too large");
        throw error;
      }
      const probe = await renderer.probeAudio(
        buffer,
        FORMAT_HINT[resource.format] || "bin",
      );
      const { problems, summary } = checkAudioProbe(probe);
      if (problems.length)
        await reject("AUDIO_INVALID", problems.join("; "), problems);
      const doc = {
        ...details,
        category: details.category || "music",
        licenceConfirmed: true,
        publicId,
        url: resource.url,
        format: summary.format,
        codec: summary.codec,
        bytes: buffer.length,
        durationSec: summary.durationSec,
        sampleRate: summary.sampleRate,
        channels: summary.channels,
        bitRate: summary.bitRate,
        sha256: createHash("sha256").update(buffer).digest("hex"),
        status: "active",
        uploadedBy: ctx.auth.adminUserId,
      };
      let created;
      try {
        created = await Audio.create(doc);
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const raced = await Audio.findOne({ publicId }).lean();
        return { audio: audioView(raced), alreadyExists: true };
      }
      await audit({
        action: "crm.social.audio.upload",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_audio",
        resourceId: String(created._id),
        metadata: { publicId, bytes: doc.bytes, durationSec: doc.durationSec },
      });
      return {
        audio: audioView(created.toObject ? created.toObject() : created),
        alreadyExists: false,
      };
    },

    async update(audioId, input, ctx) {
      await load(audioId);
      const changes = cleanDetails(input || {}, { partial: true });
      if (!Object.keys(changes).length)
        throw new BlogToolError("VALIDATION_FAILED", "No fields to update");
      const updated = await Audio.findOneAndUpdate(
        { _id: audioId, status: "active" },
        { $set: changes },
        { returnDocument: "after" },
      ).lean();
      await audit({
        action: "crm.social.audio.update",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_audio",
        resourceId: String(audioId),
        metadata: { fields: Object.keys(changes) },
      });
      return { audio: audioView(updated) };
    },

    // Not while an unpublished Reel still uses it (its video would fail to
    // re-render). Published Reels already have their video.
    async remove(audioId, ctx) {
      const audio = await load(audioId);
      const users = await Post.find({
        "reel.config.audio.audioId": String(audioId),
        status: { $ne: "published" },
      })
        .select("_id title")
        .limit(10)
        .lean();
      if (users.length)
        throw new BlogToolError(
          "AUDIO_IN_USE",
          "Remove this audio from these posts first",
          {
            posts: users.map((post) => ({
              postId: String(post._id),
              title: post.title,
            })),
          },
        );
      await Audio.updateOne(
        { _id: audioId },
        { $set: { status: "removed", removedAt: clock() } },
      );
      await storage.destroyAudio(audio.publicId).catch(() => {});
      await audit({
        action: "crm.social.audio.remove",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_audio",
        resourceId: String(audioId),
        metadata: { publicId: audio.publicId },
      });
      return { removed: true };
    },
  };
};
