import { localDate } from "./lib/time.js";
import { RUNNABLE, jobKey } from "./statuses.js";

// Nightly top-up of spare (buffer) posts (built-in job "content-buffer-refill",
// 01:00 by default). Creates buffer jobs until spares ready + in progress
// reach settings.bufferTarget. The dispatcher runs them like slot jobs (slots
// first: earlier draftBy), but they stop at "buffer" instead of being
// drafted, and wait to replace a slot that fails or misses its deadline.

// Long enough to finish overnight between slot work; unfinished ones are
// marked missed and replaced the next night.
export const BUFFER_WINDOW_MS = 18 * 60 * 60 * 1000;
const MAX_SEQUENCE = 50;

export const createBufferRefill = ({
  settingsService,
  store,
  Job,
  clock = Date.now,
}) => ({
  async run() {
    const settings = await settingsService.getContentSettings();
    if (!settings.enabled) return { enabled: false };
    const target = settings.bufferTarget;
    const have = await Job.countDocuments({
      kind: "buffer",
      status: { $in: ["buffer", ...RUNNABLE] },
    });
    const need = Math.max(0, target - have);
    const now = new Date(clock());
    const date = localDate(now, settings.timezone);
    const created = [];
    for (let n = 1; created.length < need && n <= MAX_SEQUENCE; n += 1) {
      const slot = `buffer-${n}`;
      const key = jobKey(date, slot);
      const { created: isNew } = await store.ensureSlotJob(
        {
          key,
          channel: "blog",
          kind: "buffer",
          date,
          slot,
          timezone: settings.timezone,
          prepareAt: now,
          draftBy: new Date(now.getTime() + BUFFER_WINDOW_MS),
        },
        now,
      );
      if (isNew) created.push(key);
    }
    return { enabled: true, target, had: have, created };
  },
});
