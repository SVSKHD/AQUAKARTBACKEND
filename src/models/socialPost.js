import mongoose from "mongoose";

// Social media posts (Instagram now; Facebook stored as a target only)
// created as drafts by the MCP tools (daily automation from Google Drive or
// a poster uploaded by Claude Code), reviewed by staff in the CRM, then
// published as a separate explicit action.
//
// Lifecycle (docs/SOCIAL_DRAFTS.md):
//   draft -> approved -> publishing -> published
//   draft -> rejected -> (edited) -> draft
//   approved -> (edited in the CRM) -> draft (needs approval again)
// The poster lives permanently in Cloudinary (AquaMcpMedia, Blogs/mcp_<sha>)
// until approval and after; Instagram gets its own temporary copy at publish
// time, which the Instagram cleanup worker removes.

export const SOCIAL_PLATFORMS = ["instagram", "facebook"];
export const SOCIAL_STATUSES = [
  "draft",
  "approved",
  "rejected",
  "publishing",
  "published",
];

const PlatformPublishSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["pending", "published", "failed", "unsupported"],
    },
    assetId: String, // AquaInstagramAsset.assetId
    externalId: String, // Instagram media id
    permalink: String,
    publishedAt: Date,
    lastError: { code: String, message: String, at: Date },
  },
  { _id: false },
);

const ErrorSchema = new mongoose.Schema(
  { code: String, message: String, at: Date },
  { _id: false },
);

// Reel render settings (src/social/reels/settings.js) and the rendered
// video. render.configHash must equal configHash for the video to count.
const ReelSchema = new mongoose.Schema(
  {
    config: {
      durationSec: Number,
      effect: String,
      background: String,
      fadeVideo: Boolean,
      audio: {
        type: new mongoose.Schema(
          {
            audioId: String,
            startSec: Number,
            endSec: Number,
            volume: Number,
            loop: Boolean,
            fadeInSec: Number,
            fadeOutSec: Number,
          },
          { _id: false },
        ),
        default: null,
      },
    },
    configHash: String,
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
    configuredAt: Date,
    render: {
      status: {
        type: String,
        enum: ["queued", "rendering", "ready", "failed"],
      },
      configHash: String,
      attempts: { type: Number, default: 0 },
      queuedAt: Date,
      startedAt: Date,
      finishedAt: Date,
      lockedUntil: Date,
      error: { type: ErrorSchema, default: undefined },
      video: {
        type: new mongoose.Schema(
          {
            publicId: String,
            url: String,
            bytes: Number,
            durationSec: Number,
            width: Number,
            height: Number,
            fps: Number,
            videoCodec: String,
            audioCodec: String,
            audioSampleRate: Number,
            sha256: String,
            renderedAt: Date,
          },
          { _id: false },
        ),
        default: undefined,
      },
    },
  },
  { _id: false },
);

const PublishScheduleSchema = new mongoose.Schema(
  {
    state: {
      type: String,
      enum: ["scheduled", "publishing", "published", "failed", "cancelled"],
    },
    mode: { type: String, enum: ["now", "later"] },
    at: Date,
    by: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
    setAt: Date,
    attempts: { type: Number, default: 0 },
    nextAttemptAt: Date,
    lockedUntil: Date,
    finishedAt: Date,
    lastError: { type: ErrorSchema, default: undefined },
    note: String,
  },
  { _id: false },
);

const SocialPostSchema = new mongoose.Schema(
  {
    platforms: {
      type: [{ type: String, enum: SOCIAL_PLATFORMS }],
      validate: (value) => Array.isArray(value) && value.length > 0,
    },
    title: { type: String, required: true, trim: true, maxlength: 150 },
    caption: { type: String, required: true, maxlength: 5000 },
    altText: { type: String, default: "", maxlength: 1000 },
    notes: { type: String, default: "", maxlength: 1000 },
    // Preferred posting time from the content plan; informational only
    // (nothing posts automatically).
    scheduledFor: { type: Date, default: null },
    status: {
      type: String,
      enum: SOCIAL_STATUSES,
      default: "draft",
      index: true,
    },

    media: {
      mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "AquaMcpMedia" },
      publicId: String,
      imageUrl: String,
      width: Number,
      height: Number,
      format: String,
      bytes: Number,
      sha256: String,
    },
    source: {
      type: {
        type: String,
        enum: ["google_drive", "media"],
        default: "media",
      },
      folderId: String,
      imageFileId: String,
      imageVersion: String,
      captionFileId: String,
      captionVersion: String,
      metadataFileId: String,
      metadataVersion: String,
    },
    // How an automated post was made (Blog Automation's Instagram squares):
    // which provider drew the illustration and which model wrote the caption.
    // Set only by the server's own automation, never from MCP arguments.
    origin: {
      imageProvider: String, // svg (Claude) | cloudflare | gemini
      imageModel: String,
      captionModel: String,
      contentJob: String, // the blog slot job the post was made from
      blogId: String,
      festival: String, // festival greeting posts: the festival
    },
    // sha256(poster sha + caption + platforms): the same post can't be
    // drafted twice.
    contentKey: { type: String, required: true, unique: true },

    review: {
      decision: { type: String, enum: ["approved", "rejected"] },
      by: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
      at: Date,
      note: String,
    },
    publishing: {
      instagram: { type: PlatformPublishSchema, default: undefined },
      facebook: { type: PlatformPublishSchema, default: undefined },
      lockedUntil: { type: Date, default: null },
      requestedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AquaAdminUser",
      },
    },
    publishedAt: { type: Date, default: null },

    // "image" (default, also for every older record) or "reel": a 9:16 MP4
    // rendered from the poster plus an Audio Library clip.
    format: { type: String, enum: ["image", "reel"], default: "image" },
    reel: { type: ReelSchema, default: undefined },
    // Explicit publishing instruction set by a person in the CRM (Publish
    // now / Schedule). Only state "scheduled" on an approved post is ever
    // published by the scheduler; scheduledFor above stays informational,
    // so older records are never published automatically. Times are UTC.
    publishSchedule: { type: PublishScheduleSchema, default: undefined },

    integration: {
      source: { type: String, enum: ["mcp", "crm"], default: "mcp" },
      clientId: String,
      clientName: String,
      createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
      createdByOperation: String,
      lastUpdatedByOperation: String,
    },
    history: {
      type: [
        {
          _id: false,
          status: String,
          at: Date,
          by: String,
          note: String,
        },
      ],
      default: [],
    },
  },
  { timestamps: true },
);

SocialPostSchema.index({ status: 1, createdAt: -1 });
SocialPostSchema.index({ "media.publicId": 1 });
SocialPostSchema.index({ "source.imageFileId": 1 });
SocialPostSchema.index({ "reel.render.status": 1, "reel.render.queuedAt": 1 });
SocialPostSchema.index({
  "publishSchedule.state": 1,
  "publishSchedule.nextAttemptAt": 1,
});

const SocialPost =
  mongoose.models.AquaSocialPost ||
  mongoose.model("AquaSocialPost", SocialPostSchema);

export default SocialPost;
