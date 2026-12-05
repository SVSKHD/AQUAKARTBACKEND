import { computeNextRunAt } from "../services/scheduler/schedule.js";

// Keeps the built-in "content-automation" scheduler job in step with the
// Content Automation screen: its on/off switch turns the job on/off, and slot
// edits re-plan the queue straight away instead of at the next run.

export const CONTENT_SCHEDULER_KEY = "content-automation";

export const syncContentSchedulerJob = async ({
  enabled,
  ScheduledJob,
  now = new Date(),
}) => {
  const job = await ScheduledJob.findOne({ key: CONTENT_SCHEDULER_KEY }).lean();
  if (!job) return { changed: false, reason: "not_seeded" };
  if (job.enabled === enabled) return { changed: false };
  await ScheduledJob.updateOne(
    { key: CONTENT_SCHEDULER_KEY },
    {
      $set: {
        enabled,
        nextRunAt: enabled ? computeNextRunAt(job, now) : null,
      },
    },
  );
  return { changed: true };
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
