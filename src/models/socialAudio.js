import mongoose from "mongoose";

// Audio Library for Instagram Reels (CRM → Social Posts → Audio Library).
// Only metadata and the Cloudinary reference live here; the file itself is
// in Cloudinary (resource type "video", folder aquakart/social-audio/).
// Staff confirm each file is commercially licensed when uploading.

export const AUDIO_CATEGORIES = [
  "music",
  "voiceover",
  "sound_effect",
  "ambient",
  "other",
];

const SocialAudioSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    category: {
      type: String,
      enum: AUDIO_CATEGORIES,
      default: "music",
      index: true,
    },
    artist: { type: String, default: "", trim: true, maxlength: 120 },
    licence: { type: String, default: "", trim: true, maxlength: 300 },
    notes: { type: String, default: "", trim: true, maxlength: 500 },
    licenceConfirmed: { type: Boolean, required: true },

    publicId: { type: String, required: true, unique: true },
    url: { type: String, required: true },
    format: { type: String, enum: ["mp3", "wav", "aac", "m4a"] },
    codec: String,
    bytes: Number,
    durationSec: Number,
    sampleRate: Number,
    channels: Number,
    bitRate: Number,
    sha256: { type: String, index: true },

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
