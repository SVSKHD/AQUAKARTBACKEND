import os from "node:os";
import { CONTENT_CHANNELS } from "./channels/index.js";
import { LIMITS } from "./lib/timeout.js";
import { addDays, localDate, slotInstant } from "./lib/time.js";
import { runContentJob } from "./runner.js";
import { festivalSlot } from "./settings.js";
import {
  festivalDates,
  festivalLeadDays,
  festivalNote,
  festivalPostAt,
} from "./calendar/forecast.js";
import { jobKey } from "./statuses.js";

// One dispatch = one run of the "content-automation" scheduler job:
// 1. plan today's and tomorrow's slot jobs from the current settings
//    (idempotent upserts; untouched jobs follow edited/removed slots)
// 2. mark jobs whose draftBy has passed as missed
// 3. claim due jobs one at a time and run each forward (concurrency 1)
// The scheduler's own lock already stops two dispatches running at once;
// the per-job lease also covers a run outliving that lock.

const OWNER = `${os.hostname()}:${process.pid}:content`;
// A spare promoted for a lost slot gets this long to be drafted.
const BUFFER_DRAFT_WINDOW_MS = 2 * 60 * 60 * 1000;
// An Instagram draft for a slot's blog gets this long to be made.
export const SOCIAL_WINDOW_MS = 12 * 60 * 60 * 1000;

export const createContentDispatcher = ({
  store,
  settingsService,
  channels = CONTENT_CHANNELS,
  owner = OWNER,
  clock = Date.now,
  budgetMs = LIMITS.job,
  leaseMs = LIMITS.job + 60 * 1000,
  deps = {},
  hooks = {},
  log = console,
}) => {
  // Watchdog hook: Phase 5 sends alerts from here. Never breaks a run.
  const emit = async (event) => {
    try {
      await hooks.onEvent?.(event);
    } catch (error) {
      log.error?.("content-automation: event hook failed:", error?.message);
    }
  };

  // After a slot's blog draft (or the spare that replaced it) is saved:
  // queue the same banner as a 1000x1000 Instagram draft. One per slot
  // (unique key); it only ever ends as a draft awaiting approval.
  const queueInstagram = async (outcome, settings) => {
    if (!settings.instagram?.squareDrafts) return null;
    const slotKey =
      outcome.kind === "slot"
        ? outcome.key
        : outcome.kind === "buffer" && outcome.fillsSlot
          ? outcome.fillsSlot
          : null;
    if (!slotKey) return null;
    const [date, slotName] = slotKey.split(":");
    if (!date || !slotName) return null;
    const now = new Date(clock());
    const slot = `ig-${slotName}`;
    const key = jobKey(date, slot);
    try {
      const { created } = await store.ensureSlotJob(
        {
          key,
          channel: "instagram_square",
          kind: "social",
          date,
          slot,
          timezone: settings.timezone,
          prepareAt: now,
          draftBy: new Date(now.getTime() + SOCIAL_WINDOW_MS),
          sourceJob: outcome.key,
          ...(outcome.blog ? { blog: outcome.blog } : {}),
        },
        now,
      );
      return created ? key : null;
    } catch (error) {
      // Never let the Instagram step break the blog run.
      log.error?.(
        "content-automation: queueing the Instagram post failed:",
        error?.message,
      );
      return null;
    }
  };

  const syncSlots = async (settings, now = new Date(clock())) => {
    const today = localDate(now, settings.timezone);
    const counts = { created: 0, rescheduled: 0, removed: 0 };
    const keys = [];
    for (const date of [today, addDays(today, 1)]) {
      for (const slot of settings.slots) {
        const key = jobKey(date, slot.name);
        keys.push(key);
        const times = {
          timezone: settings.timezone,
          prepareAt: slotInstant(date, slot.prepareAt, settings.timezone),
          draftBy: slotInstant(date, slot.draftBy, settings.timezone),
        };
        if (times.draftBy <= now) continue;
        const { created } = await store.ensureSlotJob(
          {
            key,
            channel: "blog",
            kind: "slot",
            date,
            slot: slot.name,
            ...times,
          },
          now,
        );
        if (created) counts.created += 1;
        else
          counts.rescheduled += await store.rescheduleUntouched(
            key,
            times,
            now,
          );
      }
    }
    counts.removed = await store.removeUntouched(
      { fromDate: today, keepKeys: keys },
      now,
    );
    return counts;
  };

  // Festival greetings: one instagram_festival job per enabled festival and
  // date (unique key `${date}:fest-<name>`, so never twice), created from
  // leadDays before the date until its post time. A greeting skipped from
  // the Content Calendar already has its (skipped) job, so it is not made.
  // Never breaks a blog run.
  const syncFestivals = async (settings, now = new Date(clock())) => {
    const festivals = settings.festivals;
    const created = [];
    if (!festivals?.enabled || !festivals.list?.length) return created;
    const today = localDate(now, settings.timezone);
    for (const festival of festivals.list) {
      if (!festival.enabled) continue;
      // Per-festival lead days / post time override the defaults; "fixed"
      // festivals repeat on the same day every year, the rest only on their
      // stored date.
      const leadDays = festivalLeadDays(festival, festivals);
      for (const date of festivalDates(
        festival,
        today,
        addDays(today, leadDays),
      )) {
        const draftBy = slotInstant(
          date,
          festivalPostAt(festival, festivals),
          settings.timezone,
        );
        if (draftBy <= now) continue;
        const slot = festivalSlot(festival.name);
        const key = jobKey(date, slot);
        const note = festivalNote(festival);
        try {
          const result = await store.ensureSlotJob(
            {
              key,
              channel: "instagram_festival",
              kind: "social",
              date,
              slot,
              timezone: settings.timezone,
              prepareAt: now,
              draftBy,
              festival: {
                name: festival.name,
                date,
                ...(note ? { note } : {}),
              },
            },
            now,
          );
          if (result.created) created.push(key);
        } catch (error) {
          log.error?.(
            "content-automation: planning a festival post failed:",
            error?.message,
          );
        }
      }
    }
    return created;
  };

  // Automation switched off: drop slot jobs that never started.
  const clearUntouched = async (now = new Date(clock())) =>
    store.removeUntouched({ fromDate: "0000-00-00", keepKeys: [] }, now);

  const run = async ({ signal } = {}) => {
    const settings = await settingsService.getContentSettings();
    if (!settings.enabled) return { enabled: false };

    const startedAt = clock();
    const planned = await syncSlots(settings, new Date(startedAt));
    planned.festivals = await syncFestivals(settings, new Date(startedAt));
    const missed = await store.markMissed(new Date(startedAt));
    const buffersUsed = [];
    // Buffer fallback: a spare finished post is drafted for a lost slot.
    const fillFromBuffer = async (slotKey) => {
      const now = clock();
      const spare = await store.promoteBuffer({
        slotKey,
        now: new Date(now),
        draftBy: new Date(now + BUFFER_DRAFT_WINDOW_MS),
      });
      if (spare) {
        buffersUsed.push({ slot: slotKey, buffer: spare.key });
        await emit({ type: "buffer_used", key: spare.key, fillsSlot: slotKey });
      }
      return spare;
    };
    for (const job of missed) {
      const spare =
        (job.kind || "slot") === "slot" ? await fillFromBuffer(job.key) : null;
      await emit({ type: "missed", ...job, filledBy: spare?.key || null });
    }

    const processed = [];
    const seen = new Set();
    while (!signal?.aborted && clock() - startedAt < budgetMs) {
      const now = clock();
      const job = await store.claimNext(
        new Date(now),
        owner,
        new Date(now + leaseMs),
      );
      if (!job) break;
      if (seen.has(job.key)) {
        await store.release(job._id, owner);
        break;
      }
      seen.add(job.key);

      const channel = channels[job.channel];
      if (!channel) {
        await store.release(job._id, owner);
        processed.push({ key: job.key, outcome: "unknown_channel" });
        continue;
      }
      const outcome = await runContentJob(job, {
        store,
        channel,
        settings,
        owner,
        clock,
        signal,
        leaseMs,
        deps,
        log,
      });
      processed.push(outcome);
      if (outcome.outcome === "failed") {
        const spare =
          outcome.kind === "slot" ? await fillFromBuffer(outcome.key) : null;
        await emit({
          type: "failed",
          ...outcome,
          filledBy: spare?.key || null,
        });
      }
      if (outcome.status === "drafted") {
        await emit({ type: "drafted", ...outcome });
        await queueInstagram(outcome, settings);
      }
      // A missing stage blocks every job the same way; stop until it exists.
      if (outcome.outcome === "waiting" || outcome.outcome === "stopped") break;
    }

    log.log?.(
      JSON.stringify({
        scope: "content-automation",
        event: "dispatch",
        ...planned,
        missed: missed.length,
        buffersUsed: buffersUsed.length,
        processed: processed.map((p) => `${p.key}:${p.outcome}`),
        ms: clock() - startedAt,
      }),
    );
    return {
      enabled: true,
      ...planned,
      missed: missed.length,
      ...(buffersUsed.length ? { buffersUsed } : {}),
      processed: processed.map(
        ({ key, from, status, outcome, stage, error }) => ({
          key,
          from,
          status,
          outcome,
          ...(stage ? { stage } : {}),
          ...(error ? { error: `${error.code}: ${error.message}` } : {}),
        }),
      ),
    };
  };

  return { run, syncSlots, clearUntouched };
};

let defaultDispatcher;

// Used by the scheduler action; built on first use so importing the
// scheduler (or its tests) never touches the database.
export const getContentDispatcher = async () => {
  if (!defaultDispatcher) {
    const [
      { createMongoContentStore },
      { contentSettings },
      { createBlogDeps },
      { createContentAlerts },
    ] = await Promise.all([
      import("./queue/mongoStore.js"),
      import("./settings.js"),
      import("./channels/blog/deps.js"),
      import("./alerts.js"),
    ]);
    const getSecret = (name) => contentSettings.getSecret(name);
    defaultDispatcher = createContentDispatcher({
      store: createMongoContentStore(),
      settingsService: contentSettings,
      deps: createBlogDeps({
        getSecret,
        getSettings: () => contentSettings.getContentSettings(),
      }),
      hooks: createContentAlerts({
        getSecret,
        getContentSettings: () => contentSettings.getContentSettings(),
      }),
    });
  }
  return defaultDispatcher;
};

export const runContentDispatch = async ({ signal } = {}) =>
  (await getContentDispatcher()).run({ signal });
