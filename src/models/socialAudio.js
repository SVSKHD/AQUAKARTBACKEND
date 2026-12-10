import mongoose from "mongoose";

// Audio Library for Instagram Reels (CRM → Audio Library).
// Only metadata lives here. The file itself is stored by one or more storage
// providers:
//   aureon      the permanent copy on the Aureon server's disk (preferred)
//   cloudinary  resource type "video", folder aquakart/social-audio/ (the
//               upload path from the CRM, and the older library copies)
// `publicId` is the library key ("aquakart/social-audio/aud_<hex>") even
// when no Cloudinary copy exists. Staff confirm each file is commercially
// licensed when uploading or importing.

// Current categories first; "music" and "sound_effect" stay valid for older
// records.
export const AUDIO_CATEGORIES = [
  "ambient",
  "premium",
  "calm",
  "energetic",
  "educational",
  "promotional",
  "instrumental",
  "voiceover",
  "other",
];
export const LEGACY_AUDIO_CATEGORIES = ["music", "sound_effect"];
export const ALL_AUDIO_CATEGORIES = [
  ...AUDIO_CATEGORIES,
  ...LEGACY_AUDIO_CATEGORIES,
];

const SocialAudioSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    category: {
      type: String,
      enum: ALL_AUDIO_CATEGORIES,
      default: "instrumental",
      index: true,
    },
    artist: { type: String, default: "", trim: true, maxlength: 120 },
    licence: { type: String, default: "", trim: true, maxlength: 300 },
    notes: { type: String, default: "", trim: true, maxlength: 500 },
    tags: { type: [String], default: [] },
    licenceConfirmed: { type: Boolean, required: true },
    source: {
      type: String,
      enum: ["upload", "import"],
      default: "upload",
    },
    sourceUrl: String,

    publicId: { type: String, required: true, unique: true },
    // Cloudinary copy (empty when the file only lives on Aureon).
    url: String,
    cloudinaryRemovedAt: Date,
    // Aureon copy: file name in the library folder, checked by SHA-256.
    aureon: {
      ref: String,
      previewRef: String,
      verifiedAt: Date,
    },
    format: { type: String, enum: ["mp3", "wav", "aac", "m4a"] },
    codec: String,
    bytes: Number,
    durationSec: Number,
    sampleRate: Number,
    channels: Number,
    bitRate: Number,
    sha256: { type: String, index: true },

    usageCount: { type: Number, default: 0 },
    lastUsedAt: Date,

    status: {
      type: String,
      enum: ["active", "removed"],
      default: "active",
      index: true,
    },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
    removedAt: Date,
  },
  { timestamps: true },
);

SocialAudioSchema.index({ status: 1, createdAt: -1 });

const SocialAudio =
  mongoose.models.AquaSocialAudio ||
  mongoose.model("AquaSocialAudio", SocialAudioSchema);

export default SocialAudio;
