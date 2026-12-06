import { RUNNABLE } from "./statuses.js";
import { CONTENT_SCHEDULER_KEY } from "./schedulerSync.js";

// Watchdog for content automation (built-in job "content-watchdog", every
// 10 minutes while automation is on). It only looks and reports: findings
// go to the CRM slot board and, at most once per ALERT_EVERY_MS per kind,
// to Discord. It never changes, retries or publishes anything; stuck work
// is picked up again by the normal dispatcher once its lease runs out.

const MINUTE = 60 * 1000;
export const WATCHDOG_LIMITS = Object.freeze({
  // The dispatcher runs every 5 minutes; one missed run is tolerated.
  dispatcherStaleMs: 20 * MINUTE,
  // A slot not "ready" this close to its deadline is at risk.
  atRiskMs: 30 * MINUTE,
  // A due job with no progress for this long is stuck.
  stuckMs: 45 * MINUTE,
  storageEveryMs: 60 * MINUTE,
  cloudinaryWarnPercent: 85,
  diskWarnBytes: 500 * 1024 * 1024,
  alertEveryMs: 6 * 60 * MINUTE,
});

const STATE_LAST_RUN = "last_run";
const STATE_STORAGE = "storage";

const finding = (key, level, message, extra = {}) => ({
  key,
  level, // "critical" | "warning" | "info"
  message,
  ...extra,
});

export const createContentWatchdog = ({
  settingsService,
  getSecret,
  ScheduledJob,
  Job,
  State,
  alerts,
  storage = {},
  clock = Date.now,
  limits = WATCHDOG_LIMITS,
  log = console,
}) => {
  const readState = (key) => State.findOne({ key }).lean();
  const writeState = (key, set) =>
    State.updateOne({ key }, { $set: set }, { upsert: true });

  const checkDispatcher = async (now) => {
    const job = await ScheduledJob.findOne({
      key: CONTENT_SCHEDULER_KEY,
    }).lean();
    if (!job)
      return [
        finding(
          "dispatcher_missing",
          "critical",
          "The content automation job does not exist yet (it is created when the server starts).",
        ),
      ];
    if (!job.enabled)
      return [
        finding(
          "dispatcher_off",
          "critical",
          "Automation is on, but the scheduled job “Content automation (blog drafts)” is turned off in Jobs.",
        ),
      ];
    const found = [];
    const last = job.lastRunAt ? new Date(job.lastRunAt).getTime() : 0;
    if (job.lastStatus !== "running" && now - last > limits.dispatcherStaleMs)
      found.push(
        finding(
          "dispatcher_stalled",
          "critical",
          last
            ? `The blog job has not run for ${Math.round((now - last) / MINUTE)} minutes.`
            : "The blog job has not run yet.",
          { lastRunAt: job.lastRunAt || null },
        ),
      );
    if (job.lastStatus === "failed")
      found.push(
        finding(
          "dispatcher_failing",
          "critical",
          `The last blog job run failed: ${String(job.lastError || "unknown error").slice(0, 200)}`,
        ),
      );
    return found;
  };

  const checkCredentials = async () =>
    (await getSecret("anthropic_api_key"))
      ? []
      : [
          finding(
            "missing_anthropic_key",
            "critical",
            "No Anthropic API key is set, so no article can be written.",
          ),
        ];

  const checkJobs = async (now, settings) => {
    const found = [];
    const active = await Job.find({ status: { $in: RUNNABLE } })
      .select(
        "key kind status prepareAt draftBy nextAttemptAt lockUntil updatedAt attempts lastError",
      )
      .lean();
    for (const job of active) {
      const draftBy = new Date(job.draftBy).getTime();
      const prepareAt = new Date(job.prepareAt).getTime();
      if (
        (job.kind || "slot") === "slot" &&
        job.status !== "ready" &&
        now < draftBy &&
        draftBy - now <= limits.atRiskMs
      )
        found.push(
          finding(
            `at_risk:${job.key}`,
            "warning",
            `${job.key} is still at “${job.status}” with ${Math.max(1, Math.round((draftBy - now) / MINUTE))} minutes to its deadline${job.lastError ? ` (last error: ${job.lastError.code})` : ""}.`,
            { job: job.key },
          ),
        );
      const waitingRetry =
        job.nextAttemptAt && new Date(job.nextAttemptAt).getTime() > now;
      const leased = job.lockUntil && new Date(job.lockUntil).getTime() > now;
      const quietFor = now - new Date(job.updatedAt || job.prepareAt).getTime();
      if (
        prepareAt <= now &&
        !waitingRetry &&
        !leased &&
        quietFor >= limits.stuckMs
      )
        found.push(
          finding(
            `stuck:${job.key}`,
            "warning",
            `${job.key} has made no progress for ${Math.round(quietFor / MINUTE)} minutes (at “${job.status}”).`,
            { job: job.key },
          ),
        );
    }
    const spares = await Job.countDocuments({
      kind: "buffer",
      status: "buffer",
    });
    if (settings.bufferTarget > 0 && spares === 0)
      found.push(
        finding(
          "buffer_empty",
          "info",
          "No spare posts are ready; a failed slot can't be covered until the nightly top-up.",
        ),
      );
    return found;
  };

  // Cloudinary plan usage and free disk space; at most once an hour.
  const checkStorage = async (now) => {
    const previous = await readState(STATE_STORAGE);
    const last = previous?.lastCheckAt
      ? new Date(previous.lastCheckAt).getTime()
      : 0;
    let data = previous?.data || null;
    if (!last || now - last >= limits.storageEveryMs) {
      data = { checkedAt: new Date(now).toISOString() };
      if (storage.cloudinaryUsage) {
        try {
          data.cloudinaryPercent = await storage.cloudinaryUsage();
        } catch (error) {
          data.cloudinaryError = String(error?.message || error).slice(0, 200);
        }
      }
      if (storage.diskFreeBytes) {
        try {
          data.diskFreeBytes = await storage.diskFreeBytes();
        } catch (error) {
          data.diskError = String(error?.message || error).slice(0, 200);
        }
      }
      await writeState(STATE_STORAGE, { lastCheckAt: new Date(now), data });
    }
    const found = [];
    if (
      typeof data?.cloudinaryPercent === "number" &&
      data.cloudinaryPercent >= limits.cloudinaryWarnPercent
    )
      found.push(
        finding(
          "cloudinary_usage",
          "warning",
          `Cloudinary plan usage is at ${Math.round(data.cloudinaryPercent)}%. Banners can't be stored once it is full.`,
          { percent: data.cloudinaryPercent },
        ),
      );
    if (
      typeof data?.diskFreeBytes === "number" &&
      data.diskFreeBytes < limits.diskWarnBytes
    )
      found.push(
        finding(
          "disk_low",
          "warning",
          `Only ${Math.round(data.diskFreeBytes / 1024 / 1024)} MB of disk is free on the server.`,
          { bytes: data.diskFreeBytes },
        ),
      );
    return { found, storage: data };
  };

  // Sends each finding kind at most once per alertEveryMs.
  const alertFor = async (found, now) => {
    const sent = [];
    for (const item of found.filter((f) => f.level !== "info")) {
      const key = `alert:${item.key}`;
      const state = await readState(key);
      const last = state?.lastAlertAt
        ? new Date(state.lastAlertAt).getTime()
        : 0;
      if (last && now - last < limits.alertEveryMs) continue;
      const result = await alerts.notify(
        `${item.level === "critical" ? "🚨" : "⚠️"} Content automation: ${item.message}`,
      );
      if (result?.sent) {
        await writeState(key, { lastAlertAt: new Date(now) });
        sent.push(item.key);
      }
    }
    return sent;
  };

  const run = async () => {
    const now = clock();
    const settings = await settingsService.getContentSettings();
    if (!settings.enabled) {
      await writeState(STATE_LAST_RUN, {
        lastCheckAt: new Date(now),
        data: { enabled: false, findings: [] },
      });
      return { enabled: false };
    }
    const checks = await Promise.allSettled([
      checkDispatcher(now),
      checkCredentials(),
      checkJobs(now, settings),
      checkStorage(now),
    ]);
    const found = [];
    let storageData = null;
    checks.forEach((outcome, index) => {
      if (outcome.status === "rejected") {
        found.push(
          finding(
            `check_failed:${index}`,
            "warning",
            `A watchdog check failed: ${String(outcome.reason?.message || outcome.reason).slice(0, 200)}`,
          ),
        );
        return;
      }
      if (index === 3) {
        found.push(...outcome.value.found);
        storageData = outcome.value.storage;
      } else found.push(...outcome.value);
    });

    let alerted = [];
    try {
      alerted = await alertFor(found, now);
    } catch (error) {
      log.error?.("content-automation: watchdog alert failed:", error?.message);
    }
    const data = {
      enabled: true,
      checkedAt: new Date(now).toISOString(),
      findings: found,
      storage: storageData,
    };
    await writeState(STATE_LAST_RUN, { lastCheckAt: new Date(now), data });
    log.log?.(
      JSON.stringify({
        scope: "content-automation",
        event: "watchdog",
        findings: found.map((f) => f.key),
        alerted,
      }),
    );
    return { ...data, alerted };
  };

  return { run };
};

// Latest watchdog result for the slot board (null before the first run).
export const readWatchdogStatus = async (State) => {
  const row = await State.findOne({ key: STATE_LAST_RUN }).lean();
  return row?.data || null;
};
