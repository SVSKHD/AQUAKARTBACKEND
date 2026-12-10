import { createHash, randomBytes } from "node:crypto";
import SocialAudioModel, {
  ALL_AUDIO_CATEGORIES,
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
import { parseRange } from "../audio/streamToken.js";
import { recommendAudio } from "../audio/recommend.js";

// Audio Library: upload (signed, browser → Cloudinary), import from a
// trusted licensed URL, register (checked with ffprobe on the server),
// list, play (signed stream with HTTP Range), recommend, edit details,
// remove. Files must be commercially licensed; staff confirm that on every
// upload and import.
//
// Storage providers (tried in the order set in Blog Automation → Settings →
// social.audio.providerOrder):
//   aureon      permanent copy on the server's disk (`aureon` store); used
//               only while its health check passes
//   cloudinary  the upload path from the CRM and the older library copies
// A file is kept on Cloudinary until an administrator releases those copies
// after checking the Aureon copies (releaseCloudinaryCopies), so nothing
// becomes unplayable during the move.

const iso = (value) => (value ? new Date(value).toISOString() : null);
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const TEXT_FIELDS = [
  ["title", 120],
  ["artist", 120],
  ["licence", 300],
  ["notes", 500],
];
const EXT = { mp3: "mp3", wav: "wav", aac: "aac", m4a: "m4a" };
const MIME = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  aac: "audio/aac",
  m4a: "audio/mp4",
};
const AUREON_REF = /^aud_[a-f0-9]{32}(\.preview)?\.(mp3|wav|aac|m4a)$/;
export const AUREON_REF_PATTERN = AUREON_REF;
// Codecs every current desktop and mobile browser plays.
const BROWSER_SAFE = /^(mp3|aac|pcm_s16le|pcm_s24le|pcm_f32le|pcm_u8)$/;

const keyOf = (publicId) => String(publicId).split("/").pop(); // aud_<hex>

// The audio as the CRM sees it. `playbackUrl` is what the player uses
// (a signed Aureon stream link, or the Cloudinary file); `url` carries the
// same value so older CRM builds keep playing.
export const audioView = (audio, { playbackUrl } = {}) => {
  if (!audio) return null;
  const onAureon = Boolean(audio.aureon?.ref);
  const onCloudinary = Boolean(audio.url);
  const play = playbackUrl ?? audio.url ?? null;
  return {
    audioId: String(audio._id),
    title: audio.title,
    category: audio.category,
    artist: audio.artist || "",
    licence: audio.licence || "",
    notes: audio.notes || "",
    tags: audio.tags || [],
    url: play,
    playbackUrl: play,
    provider: onAureon ? "aureon" : onCloudinary ? "cloudinary" : null,
    storage: { aureon: onAureon, cloudinary: onCloudinary },
    source: audio.source || "upload",
    format: audio.format || null,
    codec: audio.codec || null,
    bytes: audio.bytes ?? null,
    durationSec: audio.durationSec ?? null,
    sampleRate: audio.sampleRate ?? null,
    channels: audio.channels ?? null,
    sha256: audio.sha256 || null,
    usageCount: audio.usageCount ?? 0,
    lastUsedAt: iso(audio.lastUsedAt),
    licenceConfirmed: audio.licenceConfirmed === true,
    status: audio.status,
    createdAt: iso(audio.createdAt),
    updatedAt: iso(audio.updatedAt),
  };
};

const cleanTags = (value) => {
  if (value === undefined) return undefined;
  const list = (Array.isArray(value) ? value : String(value).split(","))
    .map((tag) =>
      String(tag || "")
        .trim()
        .toLowerCase()
        .slice(0, 30),
    )
    .filter(Boolean);
  return [...new Set(list)].slice(0, 12);
};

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
    if (!ALL_AUDIO_CATEGORIES.includes(input.category))
      throw new BlogToolError(
        "VALIDATION_FAILED",
        `category must be one of ${AUDIO_CATEGORIES.join(", ")}`,
        { field: "category" },
      );
    out.category = input.category;
  }
  const tags = cleanTags(input.tags);
  if (tags !== undefined) out.tags = tags;
  return out;
};

const requireLicence = (input) => {
  if (input?.licenceConfirmed !== true)
    throw new BlogToolError(
      "LICENCE_REQUIRED",
      "Confirm the audio is commercially licensed for Aquakart's Instagram",
      { field: "licenceConfirmed" },
    );
};

const FORMAT_HINT = {
  mp3: "mp3",
  wav: "wav",
  aac: "aac",
  m4a: "m4a",
  mp4: "m4a",
};

const DEFAULT_ORDER = ["aureon", "cloudinary"];

export const createAudioLibrary = ({
  Audio = SocialAudioModel,
  Post = SocialPostModel,
  storage = cloudinaryReelStorage,
  aureon = null,
  signer = null,
  streamUrl = (audioId, { exp, sig }) =>
    `/v1/social/audio/${audioId}/stream?exp=${exp}&sig=${encodeURIComponent(sig)}`,
  renderer,
  download = (url) =>
    downloadTrustedFile(url, {
      trustedHosts: ["res.cloudinary.com"],
      maxBytes: MAX_AUDIO_BYTES,
      timeoutMs: 60000,
    }),
  downloadExternal = (url, host) =>
    downloadTrustedFile(url, {
      trustedHosts: [host],
      maxBytes: MAX_AUDIO_BYTES,
      timeoutMs: 60000,
    }),
  getSettings = async () => ({}),
  clock = () => new Date(),
  audit = async () => {},
  log = console,
} = {}) => {
  const load = async (audioId) => {
    const audio = /^[a-f0-9]{24}$/i.test(String(audioId || ""))
      ? await Audio.findById(audioId).lean()
      : null;
    if (!audio || audio.status !== "active")
      throw new BlogToolError("AUDIO_NOT_FOUND", "No audio with that id");
    return audio;
  };

  const audioSettings = async () => {
    const settings = await getSettings().catch(() => ({}));
    return {
      order: settings?.social?.audio?.providerOrder || DEFAULT_ORDER,
      importHosts: settings?.social?.audio?.importHosts || [],
    };
  };

  // Aureon health, cached for a few seconds (a list call shouldn't stat the
  // disk once per row).
  let healthCache = null;
  const aureonHealth = async () => {
    if (!aureon)
      return {
        provider: "aureon",
        ok: false,
        writable: false,
        reason: "Aureon storage is not set up on this server",
      };
    const now = Date.now();
    if (healthCache && now - healthCache.at < 10000) return healthCache.value;
    const value = await aureon.health();
    healthCache = { at: now, value };
    return value;
  };
  const aureonUsable = async () => (await aureonHealth()).ok;

  const playbackUrlOf = (audio, aureonOk) => {
    if (audio.aureon?.ref && aureonOk && signer) {
      const token = signer.sign(String(audio._id));
      return streamUrl(String(audio._id), token);
    }
    if (!audio.url) return null;
    // Cloudinary converts on delivery: codecs some browsers can't play are
    // served as MP3 for the preview.
    return BROWSER_SAFE.test(audio.codec || "mp3")
      ? audio.url
      : audio.url.replace(/\.[a-z0-9]+$/i, ".mp3");
  };
  const viewOf = (audio, aureonOk) =>
    audioView(audio, { playbackUrl: playbackUrlOf(audio, aureonOk) });

  // Writes the permanent copy (and a browser preview when the codec needs
  // one) to Aureon. Returns the fields to save, or null when Aureon isn't
  // usable. Never throws: the Cloudinary copy keeps the file playable.
  const copyToAureon = async (publicId, buffer, summary) => {
    if (!(await aureonUsable())) return null;
    const key = keyOf(publicId);
    try {
      const ref = `${key}.${EXT[summary.format]}`;
      await aureon.put(ref, buffer);
      const fields = { ref, verifiedAt: clock() };
      if (
        !BROWSER_SAFE.test(summary.codec || "") &&
        renderer?.transcodePreview
      ) {
        const preview = await renderer
          .transcodePreview(buffer, summary.format)
          .catch(() => null);
        if (preview) {
          const previewRef = `${key}.preview.mp3`;
          await aureon.put(previewRef, preview);
          fields.previewRef = previewRef;
        }
      }
      return fields;
    } catch (error) {
      log.error?.(
        JSON.stringify({
          event: "social.audio.aureon_copy",
          ok: false,
          code: error?.code || "ERROR",
        }),
      );
      return null;
    }
  };

  const probeOrReject = async (buffer, formatHint, onReject) => {
    const probe = await renderer.probeAudio(
      buffer,
      FORMAT_HINT[formatHint] || "bin",
    );
    const { problems, summary } = checkAudioProbe(probe);
    if (problems.length) {
      await onReject();
      throw new BlogToolError("AUDIO_INVALID", problems.join("; "), {
        problems,
      });
    }
    return summary;
  };

  const sameFile = (hash) =>
    Audio.findOne({ sha256: hash, status: "active" }).lean();

  const created = async (doc, ctx, action, metadata) => {
    let record;
    try {
      record = await Audio.create(doc);
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const raced = await Audio.findOne({ publicId: doc.publicId }).lean();
      return {
        audio: viewOf(raced, await aureonUsable()),
        alreadyExists: true,
      };
    }
    await audit({
      action,
      adminUserId: ctx.auth.adminUserId,
      resourceType: "social_audio",
      resourceId: String(record._id),
      metadata,
    });
    const plain = record.toObject ? record.toObject() : record;
    return { audio: viewOf(plain, await aureonUsable()), alreadyExists: false };
  };

  return {
    load,
    categories: AUDIO_CATEGORIES,
    // Views with playback links (post views use this for the Reel's track).
    async present(records) {
      const ok = await aureonUsable();
      return records.map((record) => viewOf(record, ok));
    },

    async list({ category, q } = {}) {
      const filter = { status: "active" };
      if (category && ALL_AUDIO_CATEGORIES.includes(category))
        filter.category = category;
      if (q) {
        const pattern = {
          $regex: String(q)
            .slice(0, 60)
            .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          $options: "i",
        };
        filter.$or = [
          { title: pattern },
          { artist: pattern },
          { tags: pattern },
          { notes: pattern },
        ];
      }
      const [items, health] = await Promise.all([
        Audio.find(filter).sort({ createdAt: -1 }).limit(200).lean(),
        aureonHealth(),
      ]);
      return {
        audio: items.map((item) => viewOf(item, health.ok)),
        categories: AUDIO_CATEGORIES,
        maxBytes: MAX_AUDIO_BYTES,
        formats: ["mp3", "wav", "aac", "m4a"],
        storage: { aureon: { ok: health.ok, reason: health.reason || null } },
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
    // Calling again with the same publicId returns the same record; the same
    // file uploaded twice returns the existing track.
    async register(input, ctx) {
      const publicId = String(input?.publicId || "");
      if (!AUDIO_PUBLIC_ID.test(publicId))
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "publicId is not an Audio Library upload",
          { field: "publicId" },
        );
      requireLicence(input);
      const details = cleanDetails(input, { partial: false });
      const existing = await Audio.findOne({ publicId }).lean();
      if (existing)
        return {
          audio: viewOf(existing, await aureonUsable()),
          alreadyExists: true,
        };

      const resource = await storage.audioResource(publicId);
      if (!resource)
        throw new BlogToolError(
          "AUDIO_UPLOAD_NOT_FOUND",
          "The upload wasn't found in storage; upload the file again",
        );
      const discard = () => storage.destroyAudio(publicId).catch(() => {});
      if (!resource.bytes || resource.bytes > MAX_AUDIO_BYTES) {
        await discard();
        throw new BlogToolError(
          "AUDIO_TOO_LARGE",
          `Audio files can be at most ${Math.round(MAX_AUDIO_BYTES / 1048576)} MB`,
        );
      }
      let buffer;
      try {
        buffer = await download(resource.url);
      } catch (error) {
        if (
          error?.code === "IMAGE_TOO_LARGE" ||
          /too large/i.test(error?.message)
        ) {
          await discard();
          throw new BlogToolError(
            "AUDIO_TOO_LARGE",
            "The audio file is too large",
          );
        }
        throw error;
      }
      const summary = await probeOrReject(buffer, resource.format, discard);
      const hash = sha256(buffer);
      const duplicate = await sameFile(hash);
      if (duplicate) {
        await discard();
        return {
          audio: viewOf(duplicate, await aureonUsable()),
          alreadyExists: true,
          duplicateOf: String(duplicate._id),
        };
      }
      const aureonCopy = await copyToAureon(publicId, buffer, summary);
      return created(
        {
          ...details,
          category: details.category || "instrumental",
          licenceConfirmed: true,
          source: "upload",
          publicId,
          url: resource.url,
          ...(aureonCopy ? { aureon: aureonCopy } : {}),
          format: summary.format,
          codec: summary.codec,
          bytes: buffer.length,
          durationSec: summary.durationSec,
          sampleRate: summary.sampleRate,
          channels: summary.channels,
          bitRate: summary.bitRate,
          sha256: hash,
          status: "active",
          uploadedBy: ctx.auth.adminUserId,
        },
        ctx,
        "crm.social.audio.upload",
        {
          publicId,
          bytes: buffer.length,
          durationSec: summary.durationSec,
          aureon: Boolean(aureonCopy),
        },
      );
    },

    // Import from a licensed source by URL. Only https hosts listed in
    // settings (social.audio.importHosts) are fetched. The same file twice
    // returns the existing track.
    async importFromUrl(input, ctx) {
      requireLicence(input);
      const details = cleanDetails(input, { partial: false });
      let url;
      try {
        url = new URL(String(input?.url || ""));
      } catch (_error) {
        throw new BlogToolError("VALIDATION_FAILED", "Enter a valid URL", {
          field: "url",
        });
      }
      const host = url.hostname.toLowerCase();
      const { importHosts, order } = await audioSettings();
      const allowed = importHosts.some(
        (entry) => host === entry || host.endsWith(`.${entry}`),
      );
      if (url.protocol !== "https:" || !allowed)
        throw new BlogToolError(
          "IMPORT_HOST_NOT_ALLOWED",
          importHosts.length
            ? `Audio can only be imported over https from: ${importHosts.join(", ")}`
            : "No import sources are set up. Add the licensed source's host in Blog Automation → Settings → Social media.",
          { field: "url" },
        );
      const buffer = await downloadExternal(url.toString(), host);
      if (!buffer?.length || buffer.length > MAX_AUDIO_BYTES)
        throw new BlogToolError(
          "AUDIO_TOO_LARGE",
          `Audio files can be at most ${Math.round(MAX_AUDIO_BYTES / 1048576)} MB`,
        );
      const extension = url.pathname.split(".").pop()?.toLowerCase();
      const summary = await probeOrReject(buffer, extension, async () => {});
      const hash = sha256(buffer);
      const duplicate = await sameFile(hash);
      if (duplicate)
        return {
          audio: viewOf(duplicate, await aureonUsable()),
          alreadyExists: true,
          duplicateOf: String(duplicate._id),
        };
      const publicId = `${AUDIO_FOLDER}/aud_${hash.slice(0, 32)}`;
      let aureonCopy = null;
      let cloudinaryCopy = null;
      for (const provider of order) {
        if (provider === "aureon")
          aureonCopy = await copyToAureon(publicId, buffer, summary);
        else if (provider === "cloudinary" && storage.uploadAudio)
          cloudinaryCopy = await storage
            .uploadAudio(buffer, { publicId })
            .catch(() => null);
        if (aureonCopy || cloudinaryCopy) break;
      }
      if (!aureonCopy && !cloudinaryCopy)
        throw Object.assign(
          new BlogToolError(
            "AUDIO_STORAGE_UNAVAILABLE",
            "No audio storage is available right now; try again later",
          ),
          { retryable: true },
        );
      return created(
        {
          ...details,
          category: details.category || "instrumental",
          licenceConfirmed: true,
          source: "import",
          sourceUrl: `${url.origin}${url.pathname}`.slice(0, 500),
          publicId,
          ...(cloudinaryCopy ? { url: cloudinaryCopy.url } : {}),
          ...(aureonCopy ? { aureon: aureonCopy } : {}),
          format: summary.format,
          codec: summary.codec,
          bytes: buffer.length,
          durationSec: summary.durationSec,
          sampleRate: summary.sampleRate,
          channels: summary.channels,
          bitRate: summary.bitRate,
          sha256: hash,
          status: "active",
          uploadedBy: ctx.auth.adminUserId,
        },
        ctx,
        "crm.social.audio.import",
        { publicId, host, bytes: buffer.length },
      );
    },

    // The file's bytes for rendering: the Aureon copy (checked against the
    // SHA-256), else the Cloudinary copy.
    async readFile(record) {
      if (record.aureon?.ref && (await aureonUsable())) {
        const buffer = await aureon.read(record.aureon.ref).catch(() => null);
        if (buffer && (!record.sha256 || sha256(buffer) === record.sha256))
          return buffer;
      }
      if (record.url) return download(record.url);
      throw new BlogToolError(
        "AUDIO_UNAVAILABLE",
        "The audio file isn't available in any storage",
      );
    },

    // Signed playback with HTTP Range (GET /v1/social/audio/:id/stream).
    async openStream({ audioId, exp, sig, range }) {
      if (!signer || !signer.verify(String(audioId), exp, sig))
        throw new BlogToolError(
          "STREAM_LINK_INVALID",
          "This playback link has expired; reload the Audio Library",
        );
      const audio = await load(audioId);
      const ref = audio.aureon?.previewRef || audio.aureon?.ref;
      if (!ref || !aureon)
        throw new BlogToolError("AUDIO_UNAVAILABLE", "No stored file");
      const info = await aureon.stat(ref);
      if (!info)
        throw new BlogToolError(
          "AUDIO_UNAVAILABLE",
          "The stored audio file is missing",
        );
      const size = info.bytes;
      const parsed = parseRange(range, size);
      if (parsed === "invalid") return { status: 416, size };
      const { start, end } = parsed || { start: 0, end: size - 1 };
      const format = ref.endsWith(".preview.mp3") ? "mp3" : audio.format;
      return {
        status: parsed ? 206 : 200,
        size,
        start,
        end,
        contentType: MIME[format] || "application/octet-stream",
        etag: `"${(audio.sha256 || "").slice(0, 32)}${ref.includes(".preview.") ? "p" : ""}"`,
        stream: aureon.stream(ref, { start, end }),
      };
    },

    // Best tracks for a topic (avoids the ones used recently).
    async recommend({
      topic = "",
      keywords = [],
      exclude = [],
      limit = 5,
    } = {}) {
      const items = await Audio.find({
        status: "active",
        licenceConfirmed: true,
      })
        .limit(500)
        .lean();
      const ok = await aureonUsable();
      const usable = items.filter(
        (item) => (item.aureon?.ref && ok) || item.url,
      );
      return recommendAudio(usable, {
        topic,
        keywords,
        exclude,
        limit,
        now: clock(),
      }).map(({ audio, score, reasons }) => ({
        audio: viewOf(audio, ok),
        score,
        reasons,
      }));
    },

    async markUsed(audioId) {
      if (!/^[a-f0-9]{24}$/i.test(String(audioId || ""))) return;
      await Audio.updateOne(
        { _id: audioId },
        { $inc: { usageCount: 1 }, $set: { lastUsedAt: clock() } },
      ).catch(() => {});
    },

    async health() {
      const [aureonState, total, onAureon, cloudinaryOnly, removedCopies] =
        await Promise.all([
          aureonHealth(),
          Audio.countDocuments({ status: "active" }),
          Audio.countDocuments({
            status: "active",
            "aureon.ref": { $exists: true, $ne: null },
          }),
          Audio.countDocuments({
            status: "active",
            $or: [{ "aureon.ref": { $exists: false } }, { "aureon.ref": null }],
          }),
          Audio.countDocuments({
            status: "active",
            cloudinaryRemovedAt: { $exists: true, $ne: null },
          }),
        ]);
      let cloudinaryOk = true;
      try {
        storage.audioUploadSignature({
          publicId: `${AUDIO_FOLDER}/aud_${"0".repeat(32)}`,
          now: clock(),
        });
      } catch (_error) {
        cloudinaryOk = false;
      }
      const { order } = await audioSettings();
      return {
        order,
        providers: [
          aureonState,
          {
            provider: "cloudinary",
            ok: cloudinaryOk,
            writable: cloudinaryOk,
            ...(cloudinaryOk
              ? {}
              : { reason: "Cloudinary is not configured on the server" }),
          },
        ],
        library: {
          total,
          onAureon,
          cloudinaryOnly,
          cloudinaryCopiesReleased: removedCopies,
        },
      };
    },

    // Copies Cloudinary-only tracks to Aureon, each checked by SHA-256.
    // Nothing is deleted here.
    async migrateToAureon({ dryRun = true, limit = 25 } = {}, ctx) {
      const health = await aureonHealth();
      if (!health.ok)
        throw new BlogToolError(
          "AUREON_UNAVAILABLE",
          health.reason || "Aureon storage is not available",
        );
      const items = await Audio.find({
        status: "active",
        url: { $exists: true, $ne: null },
        $or: [{ "aureon.ref": { $exists: false } }, { "aureon.ref": null }],
      })
        .limit(Math.min(100, Math.max(1, Number(limit) || 25)))
        .lean();
      const report = { dryRun, checked: items.length, copied: 0, failed: [] };
      if (dryRun) return { ...report, wouldCopy: items.map((i) => i.title) };
      for (const item of items) {
        try {
          const buffer = await download(item.url);
          if (item.sha256 && sha256(buffer) !== item.sha256)
            throw new Error(
              "Cloudinary file doesn't match the stored checksum",
            );
          const copy = await copyToAureon(item.publicId, buffer, item);
          if (!copy) throw new Error("Aureon copy failed");
          await Audio.updateOne({ _id: item._id }, { $set: { aureon: copy } });
          report.copied += 1;
        } catch (error) {
          report.failed.push({
            audioId: String(item._id),
            title: item.title,
            message: String(error?.message || error).slice(0, 200),
          });
        }
      }
      await audit({
        action: "crm.social.audio.migrate",
        adminUserId: ctx?.auth?.adminUserId,
        resourceType: "social_audio",
        resourceId: "library",
        metadata: { copied: report.copied, failed: report.failed.length },
      });
      return report;
    },

    // Deletes Cloudinary copies of tracks whose Aureon copy passes its
    // checksum now. Explicit administrator action only; dry run by default.
    async releaseCloudinaryCopies({ dryRun = true, limit = 50 } = {}, ctx) {
      const health = await aureonHealth();
      if (!health.ok)
        throw new BlogToolError(
          "AUREON_UNAVAILABLE",
          health.reason || "Aureon storage is not available",
        );
      const items = await Audio.find({
        status: "active",
        url: { $exists: true, $ne: null },
        "aureon.ref": { $exists: true, $ne: null },
      })
        .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
        .lean();
      const report = { dryRun, checked: items.length, released: 0, kept: [] };
      for (const item of items) {
        const check = await aureon.verify(item.aureon.ref, item.sha256);
        if (!check.ok) {
          report.kept.push({ audioId: String(item._id), reason: check.reason });
          continue;
        }
        if (dryRun) {
          report.released += 1;
          continue;
        }
        try {
          await storage.destroyAudio(item.publicId);
          await Audio.updateOne(
            { _id: item._id },
            { $unset: { url: "" }, $set: { cloudinaryRemovedAt: clock() } },
          );
          report.released += 1;
        } catch (error) {
          report.kept.push({
            audioId: String(item._id),
            reason: String(error?.message || error).slice(0, 200),
          });
        }
      }
      if (!dryRun)
        await audit({
          action: "crm.social.audio.release_cloudinary",
          adminUserId: ctx?.auth?.adminUserId,
          resourceType: "social_audio",
          resourceId: "library",
          metadata: { released: report.released, kept: report.kept.length },
        });
      return report;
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
      return { audio: viewOf(updated, await aureonUsable()) };
    },

    // Not while an unpublished Reel still uses it (its video would fail to
    // re-render). Published Reels already have their video. The Aureon file
    // is kept (the library is permanent storage); only the record is
    // hidden and the Cloudinary copy deleted.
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
      if (audio.url) await storage.destroyAudio(audio.publicId).catch(() => {});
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
