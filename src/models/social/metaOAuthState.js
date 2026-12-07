import mongoose from "mongoose";

// One "Connect Instagram" attempt (Meta OAuth). Only a SHA-256 hash of the
// state is stored; the state itself travels to Meta and back once. A row is
// consumed atomically on the callback (usedAt), so a replayed state is
// refused. Rows are removed a day after they expire, which keeps replays of
// recent states recognisable as replays rather than "unknown".

export const META_OAUTH_STATE_RETENTION_SECONDS = 24 * 60 * 60;

const MetaOAuthStateSchema = new mongoose.Schema(
  {
    stateHash: { type: String, required: true, unique: true },
    platform: { type: String, required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    // CRM origin to send the admin back to (checked against an allowlist).
    returnOrigin: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

MetaOAuthStateSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: META_OAUTH_STATE_RETENTION_SECONDS },
);

export default mongoose.models.MetaOAuthState ||
  mongoose.model("MetaOAuthState", MetaOAuthStateSchema, "meta_oauth_states");
