import mongoose from "mongoose";

// Finished Reel videos sent by an MCP client (e.g. Claude Code rendering a
// reel on the user's machine) through aquakart_create_reel_upload. The MP4
// travels outside MCP JSON: the client PUTs it to
// /v1/mcp/reel-uploads/<token>, in one go or in byte ranges (Content-Range),
// and HEAD on the same URL says how many bytes arrived, so an interrupted
// transfer resumes where it stopped. Only the SHA-256 of the token is
// stored. Once every byte is in, the server checks the video, adds the
// official logo and aquakart.co.in (FFmpeg), stores the branded MP4 in
// Cloudinary and marks the upload ready; aquakart_create_reel_draft then
// makes the CRM draft from it (once: postId). See docs/MCP_REEL_IMPORT.md.
//
// status:
//   pending     created, no bytes yet
//   receiving   some bytes in (receivedBytes)
//   received    every byte in, waiting to be processed
//   processing  being checked / branded / stored (lease: lockedUntil)
//   ready       branded MP4 stored; a draft can be made from it
//   failed      the file was refused (error) or processing gave up
//
// purgeAt: when Mongo removes the record (TTL). Unused uploads go a day
// after their URL expires, ready ones after the retention period; once a
// draft is made from it the record is kept (purgeAt cleared).

const ErrorSchema = new mongoose.Schema(
  {
    code: String,
    message: String,
    problems: { type: [String], default: undefined },
    retryable: Boolean,
    at: Date,
  },
  { _id: false },
);

const McpReelUploadSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    clientId: String,
    clientName: String,
    adminUser: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
    // The client's idempotency key: creating the same upload again returns
    // this record (no second upload, no second URL).
    idempotencyKey: String,
    // The id the CRM post will get. The stored MP4 is named after it
    // (aquakart/social-reels/reel_<postId>_<hash>), which is how the social
    // media cleanup knows which post owns the video.
    reservedPostId: { type: mongoose.Schema.Types.ObjectId, required: true },
    // The upload replaces the video of that existing imported Reel
    // (aquakart_update_social_draft reelUploadId) instead of making a post.
    replacesPost: Boolean,
    // The client's video already carries the Aquakart logo: the CRM overlay
    // starts off (the branded version is still made when possible).
    preBranded: Boolean,
    // original / plain / branded versions (see AquaSocialPost reel.external).
    variants: mongoose.Schema.Types.Mixed,
    // Why an optional version couldn't be made ({ variant, code, message }).
    overlayError: mongoose.Schema.Types.Mixed,
    status: {
      type: String,
      enum: [
        "pending",
        "receiving",
        "received",
        "processing",
        "ready",
        "failed",
      ],
      default: "pending",
    },
    expectedBytes: { type: Number, required: true },
    receivedBytes: { type: Number, default: 0 },
    // Optional SHA-256 the client declared; the received file must match.
    declaredSha256: String,
    sourceSha256: String,
    fileName: String,
    // Host that holds the partial file (temp folder on that instance).
    host: String,
    // One writer at a time per upload (writer: the server process).
    writingUntil: Date,
    writer: String,
    expiresAt: { type: Date, required: true },
    receivedAt: Date,
    processing: {
      attempts: { type: Number, default: 0 },
      nextAttemptAt: Date,
      lockedUntil: Date,
      startedAt: Date,
      finishedAt: Date,
    },
    // What ffprobe said about the file as sent, and about the result.
    validation: {
      ok: Boolean,
      problems: { type: [String], default: undefined },
      source: mongoose.Schema.Types.Mixed,
      summary: mongoose.Schema.Types.Mixed,
      // copy | transcode (video is always re-encoded for the logo)
      audio: String,
      checkedAt: Date,
    },
    branding: {
      logoUrl: String,
      logoSha256: String,
      variant: String,
      domain: String,
      placement: mongoose.Schema.Types.Mixed,
      appliedAt: Date,
    },
    video: {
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
      audioMaxDb: Number,
      audioMeanDb: Number,
      profile: String,
      videoProfile: String,
      videoLevel: Number,
      videoBitRate: Number,
      maxKeyframeGapSec: Number,
      audioProfile: String,
      audioChannels: Number,
      audioBitRate: Number,
      hasAudio: Boolean,
      sha256: String,
      renderedAt: Date,
    },
    // Cover picture (a frame of the branded video), stored like any poster.
    poster: {
      mediaId: String,
      publicId: String,
      imageUrl: String,
      width: Number,
      height: Number,
      format: String,
      bytes: Number,
      sha256: String,
    },
    error: { type: ErrorSchema, default: undefined },
    readyAt: Date,
    // The draft made from it (aquakart_create_reel_draft or a replacement).
    postId: { type: mongoose.Schema.Types.ObjectId, ref: "AquaSocialPost" },
    usedAt: Date,
    purgeAt: Date,
  },
  { timestamps: true },
);
McpReelUploadSchema.index(
  { adminUser: 1, clientId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  },
);
McpReelUploadSchema.index({ status: 1, "processing.nextAttemptAt": 1 });
McpReelUploadSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

const McpReelUpload =
  mongoose.models.AquaMcpReelUpload ||
  mongoose.model("AquaMcpReelUpload", McpReelUploadSchema);

export default McpReelUpload;
