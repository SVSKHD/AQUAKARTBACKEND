import fs from "node:fs/promises";
import os from "node:os";

// Production wiring for the content automation maintenance jobs (watchdog,
// nightly buffer refill, daily summary). Loaded lazily by the scheduler
// actions, so importing the scheduler never touches the database.

let services;

const cloudinaryUsage = async () => {
  const { default: cloudinary } = await import("cloudinary");
  const usage = await cloudinary.v2.api.usage();
  const percent =
    usage?.credits?.used_percent ??
    usage?.storage?.used_percent ??
    (usage?.storage?.usage && usage?.storage?.limit
      ? (usage.storage.usage / usage.storage.limit) * 100
      : null);
  if (typeof percent !== "number") throw new Error("Usage not reported");
  return percent;
};

const diskFreeBytes = async () => {
  const stats = await fs.statfs(os.tmpdir());
  return stats.bavail * stats.bsize;
};

const build = async () => {
  const [
    { contentSettings },
    { createContentAlerts },
    { createContentWatchdog },
    { createBufferRefill },
    { createDailySummary },
    { createContentBoard },
    { createMongoContentStore },
    { default: ScheduledJob },
    { default: ContentJob },
    { default: ContentWatchdog },
  ] = await Promise.all([
    import("./settings.js"),
    import("./alerts.js"),
    import("./watchdog.js"),
    import("./bufferRefill.js"),
    import("./dailySummary.js"),
    import("./board.js"),
    import("./queue/mongoStore.js"),
    import("../models/crm/scheduledJob.js"),
    import("../models/content/contentJob.js"),
    import("../models/content/contentWatchdog.js"),
  ]);
  const getSecret = (name) => contentSettings.getSecret(name);
  const alerts = createContentAlerts({
    getSecret,
    getContentSettings: () => contentSettings.getContentSettings(),
  });
  return {
    watchdog: createContentWatchdog({
      settingsService: contentSettings,
      getSecret,
      ScheduledJob,
      Job: ContentJob,
      State: ContentWatchdog,
      alerts,
      storage: { cloudinaryUsage, diskFreeBytes },
    }),
    refill: createBufferRefill({
      settingsService: contentSettings,
      store: createMongoContentStore(),
      Job: ContentJob,
    }),
    summary: createDailySummary({
      settingsService: contentSettings,
      board: createContentBoard({ settingsService: contentSettings }),
      alerts,
    }),
  };
};

const get = async () => {
  if (!services) services = await build();
  return services;
};

export const runContentWatchdog = async () => (await get()).watchdog.run();
export const runBufferRefill = async () => (await get()).refill.run();
export const runDailySummary = async () => (await get()).summary.run();
