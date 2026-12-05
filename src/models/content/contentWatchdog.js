import mongoose from "mongoose";

// Watchdog memory: when each kind of alert was last sent (so alerts are not
// repeated every 10 minutes), when slow checks last ran, and the latest
// findings shown on the CRM slot board. One row per key.

const ContentWatchdogSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    lastAlertAt: { type: Date, default: null },
    lastCheckAt: { type: Date, default: null },
    data: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true, minimize: false },
);

export default mongoose.models.ContentWatchdog ||
  mongoose.model("ContentWatchdog", ContentWatchdogSchema, "content_watchdog");
