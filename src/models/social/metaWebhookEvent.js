import mongoose from "mongoose";

// One event received on the Meta webhook (/v1/social/meta/webhook). The
// unique eventKey makes Meta's redeliveries a no-op. Rows expire after
// RETENTION_DAYS so message contents are not kept forever.
//
//   received -> processing -> processed | failed
//   ignored: stored but not processed (platform switched off / no handler)

export const META_EVENT_STATUSES = Object.freeze([
  "received",
  "processing",
  "processed",
  "ignored",
  "failed",
]);

export const RETENTION_DAYS = 30;

const MetaWebhookEventSchema = new mongoose.Schema(
  {
    eventKey: { type: String, required: true, unique: true },
    platform: { type: String, required: true, index: true },
    source: { type: String, enum: ["changes", "messaging"], required: true },
    field: { type: String, required: true },
    kind: { type: String, required: true, index: true },
    accountId: { type: String, default: null },
    externalId: { type: String, default: null },
    senderId: { type: String, default: null },
    occurredAt: { type: Date, default: null },
    status: {
      type: String,
      enum: META_EVENT_STATUSES,
      default: "received",
      index: true,
    },
    attempts: { type: Number, default: 0 },
    handler: { type: String, default: null },
    lastError: { type: String, maxlength: 500, default: null },
    processedAt: { type: Date, default: null },
    // The event as Meta sent it. Never logged.
    payload: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true, minimize: false },
);

MetaWebhookEventSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: RETENTION_DAYS * 24 * 60 * 60 },
);

export default mongoose.models.MetaWebhookEvent ||
  mongoose.model(
    "MetaWebhookEvent",
    MetaWebhookEventSchema,
    "meta_webhook_events",
  );
