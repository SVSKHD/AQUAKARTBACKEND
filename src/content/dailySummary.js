import { draftLink } from "./alerts.js";

// Daily summary (built-in job "content-daily-summary", 18:00 by default):
// one Discord message with today's slots, drafts with links, failures and
// the spare-post level. Built from the same data as the CRM slot board.

const ICON = { drafted: "✅", missed: "⏰", buffer: "♻️" };

const lineFor = (job, settings) => {
  if (job.status === "drafted") {
    const link = draftLink(settings, job.blogId) || job.adminUrl;
    return `${ICON.drafted} **${job.slot}**: ${job.title || "draft saved"}${link ? ` — ${link}` : ""}`;
  }
  if (job.status === "skipped") return `⏭️ **${job.slot}**: skipped`;
  if (job.status === "missed")
    return `${ICON.missed} **${job.slot}**: missed its deadline${job.filledBy ? ` (spare ${job.filledBy} used)` : ""}`;
  if (job.status.startsWith("failed:"))
    return `❌ **${job.slot}**: failed at ${job.status.slice(7)}${job.lastError ? ` (${job.lastError.code})` : ""}${job.filledBy ? `; spare ${job.filledBy} used` : ""}`;
  return `⏳ **${job.slot}**: ${job.status}`;
};

export const buildSummaryText = (board, settings) => {
  const slotJobs = board.jobs;
  const drafted = slotJobs.filter((j) => j.status === "drafted").length;
  const spareDrafts = board.buffer.jobs.filter(
    (j) => j.status === "drafted" && j.fillsSlot,
  );
  const lines = [
    `📰 Blog drafts for ${board.date}: ${drafted} of ${slotJobs.length} slots drafted.`,
    ...slotJobs.map((job) => lineFor(job, settings)),
    ...spareDrafts.map(
      (job) =>
        `${ICON.buffer} Spare for ${job.fillsSlot}: ${job.title || job.key}${draftLink(settings, job.blogId) ? ` — ${draftLink(settings, job.blogId)}` : ""}`,
    ),
    `Spare posts ready: ${board.buffer.ready} of ${board.buffer.target}.`,
  ];
  if (!slotJobs.length) lines.splice(1, 0, "No slots were planned today.");
  if (drafted) lines.push("Review and publish the drafts in Products → Blogs.");
  return lines.join("\n");
};

export const createDailySummary = ({ settingsService, board, alerts }) => ({
  async run() {
    const settings = await settingsService.getContentSettings();
    if (!settings.enabled) return { enabled: false };
    const data = await board.list();
    const text = buildSummaryText(data, settings);
    const delivery = await alerts.notify(text);
    return {
      enabled: true,
      date: data.date,
      sent: Boolean(delivery?.sent),
      ...(delivery?.reason ? { reason: delivery.reason } : {}),
      text,
    };
  },
});
