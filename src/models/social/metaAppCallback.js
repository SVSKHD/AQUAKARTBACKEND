import mongoose from "mongoose";

// One Meta app callback: deauthorize or data deletion request
// (src/social/meta/appCallbacks.js). Holds a SHA-256 hash of the Meta user
// id, never the id. Data deletion records carry the confirmation code Meta
// shows the person, so they can check the status page.

const MetaAppCallbackSchema = new mongoose.Schema(
  {
    kind: {
      type: String,
      enum: ["deauthorize", "data_deletion"],
      required: true,
    },
    platform: { type: String, required: true },
    userIdHash: { type: String, required: true },
    confirmationCode: { type: String, default: undefined },
    receivedAt: { type: Date, required: true },
    status: {
      type: String,
      enum: ["received", "completed", "failed"],
      default: "received",
    },
    completedAt: { type: Date, default: null },
    actions: { type: [String], default: [] },
    error: { type: String, maxlength: 300, default: null },
  },
  { timestamps: true },
);

MetaAppCallbackSchema.index(
  { confirmationCode: 1 },
  { unique: true, sparse: true },
);

export default mongoose.models.MetaAppCallback ||
  mongoose.model(
    "MetaAppCallback",
    MetaAppCallbackSchema,
    "meta_app_callbacks",
  );
