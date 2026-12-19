import mongoose from "mongoose";
import {
  CHANNELS,
  JOB_KINDS,
  MAX_ATTEMPTS,
  STAGES,
  STATUSES,
} from "../../content/statuses.js";

// One row per (date, slot): the queue entry for content automation. The
// unique index makes planning idempotent; lockedBy/lockUntil is the lease
// that keeps two workers off the same job.

const HistorySchema = new mongoose.Schema(
  {
    status: { type: String, required: true },
    from: { type: String, default: null },
    stage: { type: String, default: null },
    note: { type: String, maxlength: 500, default: null },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const FestivalSchema = new mongoose.Schema(
  { name: String, date: String, note: String },
  { _id: false },
);

// Image studio jobs: what staff asked for. concept is set when a job is
// requeued with "same concept" (Claude is not asked again).
const StudioConceptSchema = new mongoose.Schema(
  {
    eyebrow: String,
    headline: String,
    subline: String,
    scene: String,
    // The products the picture is about and the people in it (newer
    // concepts; older ones have neither).
    subjects: {
      type: [{ _id: false, name: String, look: String }],
      default: undefined,
    },
    people: String,
    caption: String,
    altText: String,
  },
  { _id: false },
);
const StudioSchema = new mongoose.Schema(
  {
    topic: { type: String, maxlength: 300 },
    blogId: { type: String, default: null },
    note: { type: String, maxlength: 500, default: null },
    requestedBy: { type: String, maxlength: 120, default: null },
    fromJob: { type: String, default: null },
    concept: { type: StudioConceptSchema, default: undefined },
  },
  { _id: false },
);

const ContentJobSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true }, // `${date}:${slot}`
    channel: { type: String, enum: CHANNELS, default: "blog" },
    kind: { type: String, enum: JOB_KINDS, default: "slot" },
    date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    slot: { type: String, required: true },
    timezone: { type: String, required: true },
    prepareAt: { type: Date, required: true },
    draftBy: { type: Date, required: true },

    status: { type: String, enum: STATUSES, default: "planned", index: true },
    attempts: { type: Number, default: 0, min: 0, max: MAX_ATTEMPTS },
    nextAttemptAt: { type: Date, default: null },
    lastError: {
      type: new mongoose.Schema(
        {
          stage: { type: String, enum: STAGES },
          code: String,
          message: { type: String, maxlength: 1000 },
          at: Date,
        },
        { _id: false },
      ),
      default: null,
    },

    lockedBy: { type: String, default: null },
    lockUntil: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },

    topic: { type: mongoose.Schema.Types.ObjectId, ref: "ContentTopic" },
    blog: { type: mongoose.Schema.Types.ObjectId, ref: "AquaBlog" },
    // Buffer fallback: a spare (buffer) job drafted in place of a slot that
    // failed or missed its deadline. fillsSlot on the buffer job, filledBy
    // on the slot job; both hold job keys.
    fillsSlot: { type: String, default: null },
    filledBy: { type: String, default: null },
    // Banner jobs only: staff explicitly allowed a banner for a PUBLISHED
    // blog (CRM "Published" list). Without it a banner job only touches
    // drafts.
    liveBlog: { type: Boolean, default: false },
    // Social jobs only: the slot (or spare) job whose banner and blog this
    // Instagram post is made from.
    sourceJob: { type: String, default: null },
    // instagram_festival jobs: the festival from settings.festivals.
    festival: { type: FestivalSchema, default: undefined },
    // Content Calendar: staff moved this one blog slot occurrence; slot
    // setting changes no longer move or drop it (src/content/calendar).
    timesPinned: { type: Boolean, default: false },
    // instagram_studio jobs: the CRM request.
    studio: { type: StudioSchema, default: undefined },
    history: { type: [HistorySchema], default: [] },
  },
  { timestamps: true },
);

ContentJobSchema.index({ date: 1, slot: 1 }, { unique: true });
ContentJobSchema.index({ status: 1, prepareAt: 1 });
// Content Calendar history (finished jobs, newest first).
ContentJobSchema.index({ status: 1, finishedAt: -1 });

export default mongoose.models.ContentJob ||
  mongoose.model("ContentJob", ContentJobSchema, "content_jobs");
