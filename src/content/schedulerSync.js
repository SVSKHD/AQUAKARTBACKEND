import { computeNextRunAt } from "../services/scheduler/schedule.js";

// Keeps the built-in "content-automation" scheduler job in step with the
// Content Automation screen: its on/off switch turns the job on/off, and slot
// edits re-plan the queue straight away instead of at the next run.

export const CONTENT_SCHEDULER_KEY = "content-automation";
// Every built-in job switched by the Content Automation on/off setting.
export const CONTENT_SCHEDULER_KEYS = Object.freeze([
  CONTENT_SCHEDULER_KEY,
  "content-watchdog",
  "content-buffer-refill",
  "content-daily-summary",
]);

const syncOne = async (key, enabled, ScheduledJob, now) => {
  const job = await ScheduledJob.findOne({ key }).lean();
  if (!job) return { key, changed: false, reason: "not_seeded" };
  if (job.enabled === enabled) return { key, changed: false };
  await ScheduledJob.updateOne(
    { key },
    {
      $set: {
        enabled,
        nextRunAt: enabled ? computeNextRunAt(job, now) : null,
      },
    },
  );
  return { key, changed: true };
};

export const syncContentSchedulerJob = async ({
  enabled,
  ScheduledJob,
  now = new Date(),
}) => {
  const jobs = [];
  for (const key of CONTENT_SCHEDULER_KEYS)
    jobs.push(await syncOne(key, enabled, ScheduledJob, now));
  return { changed: jobs.some((job) => job.changed), jobs };
};

export const createContentAutomationSync = ({
  settingsService,
  dispatcher,
  ScheduledJob,
  clock = Date.now,
  log = console,
}) => {
  const apply = async () => {
    const settings = await settingsService.getContentSettings();
    const now = new Date(clock());
    const scheduler = await syncContentSchedulerJob({
      enabled: settings.enabled,
      ScheduledJob,
      now,
    });
    const queue = settings.enabled
      ? await dispatcher.syncSlots(settings, now)
      : { removed: await dispatcher.clearUntouched(now) };
    return { enabled: settings.enabled, scheduler, queue };
  };

  return {
    apply,
    // Call once at startup (after the scheduler seeded its jobs).
    async register() {
      const unsubscribe = settingsService.onChange(async (change) => {
        if (change?.type !== "settings") return;
        try {
          await apply();
        } catch (error) {
          log.error?.(
            "content-automation: sync after settings change failed:",
            error?.message,
          );
        }
      });
      try {
        await apply();
      } catch (error) {
        log.error?.("content-automation: startup sync failed:", error?.message);
      }
      return unsubscribe;
    },
  };
};

// Production wiring, used from index.js.
export const registerContentAutomation = async () => {
  const [
    { default: ScheduledJob },
    { contentSettings },
    { getContentDispatcher },
    { seedSystemJobs },
  ] = await Promise.all([
    import("../models/crm/scheduledJob.js"),
    import("./settings.js"),
    import("./dispatcher.js"),
    import("../services/scheduler/index.js"),
  ]);
  await seedSystemJobs();
  return createContentAutomationSync({
    settingsService: contentSettings,
    dispatcher: await getContentDispatcher(),
    ScheduledJob,
  }).register();
};
