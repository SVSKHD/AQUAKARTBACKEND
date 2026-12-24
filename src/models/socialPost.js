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

// Destinations a post can go to. instagram: the post itself; threads and
// youtube: their own publishers (post.threads / post.youtube), queued when
// publishing starts. A post without instagram skips the Instagram publish.
export const SOCIAL_PLATFORMS = ["instagram", "facebook", "threads", "youtube"];
export const SOCIAL_STATUSES = [
  "draft",
  "approved",
  "rejected",
  "publishing",
  "published",
];

// Errors keep the sanitized details Meta gave (never a token): Graph error
// code/subcode/trace id, the HTTP status, the container status text and the
// step that failed. Older records only have code, message and at.
const ErrorSchema = new mongoose.Schema(
  {
    code: String,
    message: String,
    at: Date,
    retryable: Boolean,
    step: String,
    httpStatus: Number,
    graphCode: Number,
    graphSubcode: Number,
    graphType: String,
    fbtraceId: String,
    userMessage: String,
    containerStatus: String,
    metaErrorCode: Number,
  },
  { _id: false },
);

const PlatformPublishSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      // skipped: the post goes to Threads / YouTube only.
      enum: ["pending", "published", "failed", "unsupported", "skipped"],
    },
    assetId: String, // AquaInstagramAsset.assetId
    externalId: String, // Instagram media id
    permalink: String,
    publishedAt: Date,
    // Where a running publish is: preparing | container | processing |
    // publishing | verifying (shown in the CRM).
    step: String,
    stepAt: Date,
    // The last attempt's outcome when it did not publish:
    //   not_sent  - stopped before Meta was asked to publish
    //   failed    - Meta refused or could not process it (nothing posted)
    //   uncertain - Meta may have published it; reconciled before any retry
    outcome: { type: String, enum: ["not_sent", "failed", "uncertain"] },
    // Fresh-attempt number: part of the idempotency keys, so a confirmed
    // failure (e.g. an expired token, since fixed) can be tried again
    // instead of replaying the stored error. 0 for every older record.
    attempt: { type: Number, default: 0 },
    lastError: { type: ErrorSchema, default: undefined },
  },
  { _id: false },
);

// Reel render settings (src/social/reels/settings.js) and the rendered
// video. render.configHash must equal configHash for the video to count.
// One slide of a multi-slide Reel (src/content/creative/slides.js): the
// words Claude wrote (edited in the CRM) and the picture behind them. The
// words and the logo are drawn by the app; the picture is a stored photo.
const SlideSchema = new mongoose.Schema(
  {
    id: String,
    role: { type: String, enum: ["hook", "value"] },
    eyebrow: String,
    headline: String,
    answer: String,
    points: [String],
    cta: String,
    durationSec: Number,
    motion: {
      type: String,
      enum: ["still", "zoom_in", "zoom_out", "parallax"],
    },
    art: {
      url: String,
      publicId: String,
      sha256: String,
      width: Number,
      height: Number,
      // photo (GPT Image), detail (crop of another slide's photo), reuse
      source: String,
      subject: String,
      imageRequestId: String,
      check: mongoose.Schema.Types.Mixed,
    },
  },
  { _id: false },
);

const ReelSchema = new mongoose.Schema(
  {
    config: {
      // single (one picture, the original Reels) | slides
      mode: { type: String, enum: ["single", "slides"] },
      slides: { type: [SlideSchema], default: undefined },
      transition: {
        type: new mongoose.Schema(
          // "type" must be wrapped: a bare `type` key is Mongoose's own.
          { type: { type: String }, durationSec: Number },
          { _id: false },
        ),
        default: undefined,
      },
      durationSec: Number,
      effect: String,
      background: String,
      fadeVideo: Boolean,
      // Silent Reels: "aac" (silent AAC track) or "none" (video-only).
      silentTrack: String,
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
      // Aureon Music (src/social/reels/music.js): { provider: "aureon",
      // selection: automatic | manual, trackId, startSec, volume, fades,
      // title, artist }. The silent video is rendered here; Aureon mixes the
      // track in. null: no Aureon music (audio above, or silent).
      music: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    configHash: String,
    // Slide Reels: the cover frame (ms) Instagram shows, slide 1 with its
    // text in.
    coverOffsetMs: Number,
    // Single-picture settings kept while a Reel is in slide mode, so
    // switching back restores them.
    singleConfig: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // The slides while the Reel is a single picture (switch back in the CRM).
    slidesConfig: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // The server picks the track (automation): it may re-pick when the
    // library changes while the Reel waits for audio.
    autoAudio: { type: Boolean, default: false },
    // automatic (server picks a track, silent when none fits) | manual |
    // none (silent on purpose). Older records: derived (audioModeOf).
    audioMode: { type: String, enum: ["automatic", "manual", "none"] },
    // Why an automatic Reel is silent ("no licensed track fits").
    audioNote: String,
    // Show the published Reel in the profile grid too (settings at save).
    shareToFeed: { type: Boolean, default: true },
    audioPick: {
      reasons: [String],
      pickedAt: Date,
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
    configuredAt: Date,
    // A finished video made outside Aquakart and imported through MCP
    // (aquakart_create_reel_upload / aquakart_create_reel_draft). The server
    // never renders it again: render is set "ready" with the branded MP4,
    // and the Reel settings (picture, motion, audio) don't apply.
    external: {
      type: new mongoose.Schema(
        {
          uploadId: { type: mongoose.Schema.Types.ObjectId },
          // SHA-256 of the file as the client sent it (one draft per video).
          sourceSha256: String,
          category: String,
          language: String,
          client: String,
          importedAt: Date,
          audio: String,
          branding: mongoose.Schema.Types.Mixed,
          source: mongoose.Schema.Types.Mixed,
          replacedAt: Date,
          // The client said its video already carries the Aquakart logo, so
          // the CRM overlay starts off.
          preBranded: Boolean,
          // The stored versions (same fields as render.video):
          //   original: the file exactly as uploaded (kept unchanged)
          //   plain:    publishable without the CRM overlay (the original
          //             itself when it already meets the Reels checks)
          //   branded:  with the CRM logo + aquakart.co.in overlay
          // render.video is the one in use; the overlay toggle switches it.
          variants: mongoose.Schema.Types.Mixed,
          // enabled: the CRM overlay is on the video in use. error: why a
          // version couldn't be made (the toggle is then unavailable).
          overlay: mongoose.Schema.Types.Mixed,
        },
        { _id: false },
      ),
      default: undefined,
    },
    render: {
      status: {
        type: String,
        // waiting_audio: a Reel that needs a track first (no audio in the
        // library yet); it is queued again as soon as one is available.
        enum: ["waiting_audio", "queued", "rendering", "ready", "failed"],
      },
      configHash: String,
      attempts: { type: Number, default: 0 },
      // Encoding profile (standard | compatibility | fallback).
      profile: String,
      queuedAt: Date,
      // Retry backoff: a retried render waits until then.
      nextAttemptAt: Date,
      startedAt: Date,
      finishedAt: Date,
      lockedUntil: Date,
      error: { type: ErrorSchema, default: undefined },
      // What happened to the Aureon music of the current video: state
      // mixed | silent | skipped, the track, the Aureon job, and why a
      // Reel went out silent. Display and audit only.
      music: { type: mongoose.Schema.Types.Mixed, default: undefined },
      // The last validation: problems found and the probe summary.
      validation: {
        type: new mongoose.Schema(
          {
            profile: String,
            ok: Boolean,
            problems: [String],
            checkedAt: Date,
            summary: mongoose.Schema.Types.Mixed,
          },
          { _id: false },
        ),
        default: undefined,
      },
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
    // Set by automatic publishing (social:autopublish), not by a person.
    auto: Boolean,
    client: String,
  },
  { _id: false },
);

// How the post gets published: manual (a person approves in the CRM),
// auto_now or auto_scheduled (an MCP client with social:autopublish, while
// Settings → social.autoPublish.enabled is on). docs/SOCIAL_AUTOPUBLISH.md
const PublishModeSchema = new mongoose.Schema(
  {
    mode: {
      type: String,
      enum: ["manual", "auto_now", "auto_scheduled"],
      default: "manual",
    },
    at: Date,
    by: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
    client: String,
    setAt: Date,
    note: String,
  },
  { _id: false },
);

// The Reel's video again as an Instagram Story, tracked separately from the
// Reel (src/social/storyPublisher.js).
const StorySchema = new mongoose.Schema(
  {
    state: {
      type: String,
      enum: [
        "pending",
        "publishing",
        "verified",
        "failed",
        "uncertain",
        "skipped",
      ],
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: Date,
    lockedUntil: Date,
    containerId: String,
    containerCreatedAt: Date,
    mediaId: String,
    publishedAt: Date,
    verifiedAt: Date,
    lastError: { type: ErrorSchema, default: undefined },
  },
  { _id: false },
);

// The same approved picture or Reel video cross-posted to Threads after the
// Instagram publish, tracked on its own (src/social/threadsPublisher.js): a
// Threads failure never touches the Instagram post, and the Instagram post is
// never published again for it. Older posts have no `threads` (never sent).
const ThreadsSchema = new mongoose.Schema(
  {
    state: {
      type: String,
      enum: [
        "pending",
        "publishing",
        "published",
        "failed",
        "uncertain",
        "skipped",
      ],
    },
    // Why it was skipped (cross-posting off, the post's tick, a person).
    skippedReason: String,
    attempts: { type: Number, default: 0 },
    nextAttemptAt: Date,
    lockedUntil: Date,
    mediaType: { type: String, enum: ["IMAGE", "VIDEO"] },
    // The text sent (the caption within Threads' 500-character limit).
    text: String,
    textShortened: Boolean,
    containerId: String,
    containerCreatedAt: Date,
    mediaId: String, // Threads post id (external id)
    permalink: String,
    publishedAt: Date,
    verifiedAt: Date,
    accountId: String,
    lastError: { type: ErrorSchema, default: undefined },
  },
  { _id: false },
);

// The Reel's video uploaded to YouTube as a Short, tracked on its own
// (src/social/youtube/publisher.js): a YouTube failure never touches
// Instagram or Threads. sessionUrl is the resumable upload session (saved
// before any byte is sent; never shown or logged).
const YoutubeSchema = new mongoose.Schema(
  {
    state: {
      type: String,
      enum: [
        "pending",
        "publishing",
        "processing",
        "published",
        "failed",
        "uncertain",
        "skipped",
      ],
    },
    skippedReason: String,
    attempts: { type: Number, default: 0 },
    nextAttemptAt: Date,
    lockedUntil: Date,
    sessionUrl: String,
    sessionStartedAt: Date,
    bytes: Number,
    // The metadata sent with the upload (snapshot).
    meta: { type: mongoose.Schema.Types.Mixed, default: undefined },
    channelId: String,
    videoId: String,
    url: String,
    uploadStatus: String,
    processingStatus: String,
    privacy: String,
    uploadedAt: Date,
    publishedAt: Date,
    verifiedAt: Date,
    lastError: { type: ErrorSchema, default: undefined },
  },
  { _id: false },
);

// YouTube title, description, tags, category, language, privacy and the
// audience / synthetic-content disclosures (src/social/youtube/metadata.js).
// Unset fields use the defaults there.
const YoutubeMetaSchema = new mongoose.Schema(
  {
    title: { type: String, maxlength: 100 },
    description: { type: String, maxlength: 5000 },
    tags: { type: [String], default: undefined },
    categoryId: String,
    language: String,
    audioLanguage: String,
    privacy: { type: String, enum: ["public", "unlisted", "private"] },
    madeForKids: Boolean,
    containsSyntheticMedia: Boolean,
    notifySubscribers: Boolean,
  },
  { _id: false },
);

// Social SEO research for the caption and hashtags (src/social/seo).
const SeoSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["pending", "researching", "ready", "fallback", "failed"],
    },
    source: String, // meta_api | cache | topic_suggestions
    researchedAt: Date,
    topic: String,
    keywords: [String],
    hashtags: [
      {
        _id: false,
        tag: String,
        score: Number,
        sources: [String],
        posts: Number,
      },
    ],
    references: [
      {
        _id: false,
        kind: String, // hashtag_top | competitor
        account: String,
        hashtag: String,
        permalink: String,
        mediaType: String,
        likeCount: Number,
        commentsCount: Number,
        timestamp: Date,
      },
    ],
    suggestedCaption: String,
    notes: [String],
    error: { type: ErrorSchema, default: undefined },
  },
  { _id: false },
);

// Temporary Cloudinary media deleted after the Reel and the Story are
// verified (src/social/cleanup.js). History never depends on these URLs.
const CleanupSchema = new mongoose.Schema(
  {
    state: {
      type: String,
      enum: ["not_eligible", "pending", "running", "completed", "failed"],
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: Date,
    lockedUntil: Date,
    finishedAt: Date,
    bytesRecovered: Number,
    deleted: [
      {
        _id: false,
        publicId: String,
        resourceType: String,
        bytes: Number,
        at: Date,
      },
    ],
    kept: [{ _id: false, publicId: String, reason: String }],
    lastError: { type: ErrorSchema, default: undefined },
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
    // The 9:16 Reel artwork while the post goes out as a 4:5 picture (no
    // audio, or staff chose a picture). A later Reel switches back to it.
    reelArtwork: {
      type: {
        mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "AquaMcpMedia" },
        publicId: String,
        imageUrl: String,
        width: Number,
        height: Number,
        format: String,
        bytes: Number,
        sha256: String,
      },
      default: undefined,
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
      // Approved by automatic publishing (no person reviewed it).
      auto: Boolean,
    },
    publishing: {
      instagram: { type: PlatformPublishSchema, default: undefined },
      facebook: { type: PlatformPublishSchema, default: undefined },
      lockedUntil: { type: Date, default: null },
      // Lease owner: only the worker holding it renews the lease or writes
      // the outcome (a stale worker's late writes are ignored).
      owner: { type: String, default: null },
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
    publishMode: { type: PublishModeSchema, default: undefined },
    story: { type: StorySchema, default: undefined },
    // "Also post it to the Story" tick: true/false set in the CRM, null =
    // follow Blog Automation → Settings (social.reels.publishStory).
    storyOnPublish: { type: Boolean, default: null },
    threads: { type: ThreadsSchema, default: undefined },
    // "Also post it to Threads" tick: true/false set in the CRM, null =
    // follow Blog Automation → Settings (social.threads.crossPost).
    threadsOnPublish: { type: Boolean, default: null },
    youtube: { type: YoutubeSchema, default: undefined },
    youtubeMeta: { type: YoutubeMetaSchema, default: undefined },
    // "Also upload it to YouTube" tick: true/false, null = the post's
    // platforms list (youtube in it).
    youtubeOnPublish: { type: Boolean, default: null },
    seo: { type: SeoSchema, default: undefined },
    cleanup: { type: CleanupSchema, default: undefined },
    // Campaign: the post id is the campaign id; these link it to the blog,
    // the slot and the lightweight history kept after cleanup.
    campaign: {
      slot: String,
      topic: String,
      blogTitle: String,
      approvedAt: Date,
      approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AquaAdminUser",
      },
      reelMediaId: String,
      reelPermalink: String,
      // Creative system v2: style and Reel motion Claude chose, and the part
      // of the 9:16 artwork (fractions of its height) a zoom may move so the
      // headline and logo stay still; only for that artwork (mediaId).
      creativeVersion: Number,
      composition: String,
      // Slide Reels: Claude's creative direction (products, looks, light),
      // so a slide can get a new photo of the same products from the CRM.
      slideDirection: { type: mongoose.Schema.Types.Mixed, default: undefined },
      motionArea: {
        mediaId: String,
        top: Number,
        height: Number,
      },
      storyMediaId: String,
      threadsMediaId: String,
      threadsPermalink: String,
      youtubeVideoId: String,
      youtubeUrl: String,
      audio: {
        audioId: String,
        // "aureon" for Aureon Music tracks (trackId), else the Audio Library.
        provider: String,
        trackId: String,
        title: String,
        artist: String,
        licence: String,
      },
    },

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
SocialPostSchema.index({ "story.state": 1, "story.nextAttemptAt": 1 });
SocialPostSchema.index({ "cleanup.state": 1, "cleanup.nextAttemptAt": 1 });
SocialPostSchema.index({ "threads.state": 1, "threads.nextAttemptAt": 1 });
SocialPostSchema.index({ "youtube.state": 1, "youtube.nextAttemptAt": 1 });
// One draft per imported video file (MCP external Reels).
SocialPostSchema.index(
  { "reel.external.sourceSha256": 1 },
  {
    unique: true,
    partialFilterExpression: {
      "reel.external.sourceSha256": { $type: "string" },
    },
  },
);
// Content Calendar range queries.
SocialPostSchema.index({ "publishSchedule.at": 1 });
SocialPostSchema.index({ publishedAt: 1 });
SocialPostSchema.index({ createdAt: 1 });

const SocialPost =
  mongoose.models.AquaSocialPost ||
  mongoose.model("AquaSocialPost", SocialPostSchema);

export default SocialPost;
