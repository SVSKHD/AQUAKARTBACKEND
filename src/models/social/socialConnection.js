import mongoose from "mongoose";

// Connection status per platform (instagram, threads, youtube).
// Never holds a token: the token lives encrypted in aqua-env
// (INSTAGRAM_ACCESS_TOKEN, THREADS_ACCESS_TOKEN). tokenFingerprint is a short SHA-256 prefix so
// staff can tell tokens apart without seeing them.

const SocialConnectionSchema = new mongoose.Schema(
  {
    platform: { type: String, required: true, unique: true },
    accountId: { type: String, default: null },
    username: { type: String, default: null },
    tokenType: { type: String, default: null },
    // null = Meta reports no expiry (expires_at 0).
    expiresAt: { type: Date, default: null },
    dataAccessExpiresAt: { type: Date, default: null },
    scopes: { type: [String], default: [] },
    tokenFingerprint: { type: String, default: null },
    connectedAt: { type: Date, default: null },
    connectedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    lastCheckedAt: { type: Date, default: null },
    lastCheckOk: { type: Boolean, default: null },
    lastSuccessAt: { type: Date, default: null },
    lastError: { type: String, maxlength: 500, default: null },
    lastAttemptAt: { type: Date, default: null },
    lastAttemptError: { type: String, maxlength: 500, default: null },
    // Threads: when the token was issued, its automatic renewal (lease,
    // last success/attempt/error) and Meta's deauthorize callback.
    issuedAt: { type: Date, default: null },
    lastRefreshedAt: { type: Date, default: null },
    lastRefreshAttemptAt: { type: Date, default: null },
    lastRefreshError: { type: String, maxlength: 500, default: null },
    refreshLockedUntil: { type: Date, default: null },
    deauthorizedAt: { type: Date, default: null },
    // YouTube: the channel's handle and picture, and whether Google refused
    // the stored refresh token (revoked / expired) so it must be connected
    // again. The refresh token itself is in aqua-env (YOUTUBE_REFRESH_TOKEN).
    displayName: { type: String, default: null },
    pictureUrl: { type: String, default: null },
    needsReconnect: { type: Boolean, default: false },
  },
  { timestamps: true, minimize: false },
);

export default mongoose.models.SocialConnection ||
  mongoose.model(
    "SocialConnection",
    SocialConnectionSchema,
    "social_connections",
  );
