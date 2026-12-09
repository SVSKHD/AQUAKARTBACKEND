import { sendDiscord } from "./providers/discord.js";

// Discord alerts for pipeline events (drafted, failed, missed, buffer used).
// Without a webhook in settings this does nothing. Alerts never break a
// run: the dispatcher swallows and logs any error from here.

const EVENT_TEXT = {
  drafted: (e, link) =>
    e.kind === "social" || e.kind === "studio"
      ? `📸 Instagram post ready for approval in CRM → Social Posts: **${e.key}**`
      : e.kind === "banner"
        ? `🖼️ Banner added to draft **${e.key}**${link ? `\n${link}` : ""}`
        : `✅ Blog draft ready for review: **${e.key}**${e.fillsSlot ? ` (spare post for ${e.fillsSlot})` : ""}${link ? `\n${link}` : ""}`,
  failed: (e) =>
    e.kind === "social" || e.kind === "studio"
      ? `❌ Instagram post **${e.key}** failed at ${e.stage}: ${e.error?.code || ""} ${e.error?.message || ""}`.trim()
      : e.kind === "banner"
        ? `❌ Banner job **${e.key}** failed at ${e.stage}: ${e.error?.code || ""} ${e.error?.message || ""}`.trim()
        : `❌ Blog slot **${e.key}** failed at ${e.stage}: ${e.error?.code || ""} ${e.error?.message || ""}`.trim() +
          (e.filledBy
            ? `\nA spare post (${e.filledBy}) is being drafted instead.`
            : "\nNo spare post was available."),
  missed: (e) =>
    e.kind === "banner" || e.kind === "studio"
      ? `⏰ ${e.kind === "banner" ? "Banner job" : "Instagram post"} **${e.key}** ran out of time (stopped at ${e.from}).`
      : `⏰ Blog slot **${e.key}** missed its deadline (stopped at ${e.from}).` +
        (e.filledBy
          ? `\nA spare post (${e.filledBy}) is being drafted instead.`
          : "\nNo spare post was available."),
  buffer_used: (e) => `♻️ Spare post ${e.key} is filling slot ${e.fillsSlot}.`,
};

export const draftLink = (settings, blogId) => {
  const template = settings?.links?.crmDraftUrl;
  return template && blogId
    ? template.replace("{id}", encodeURIComponent(blogId))
    : null;
};

export const createContentAlerts = ({
  getSecret,
  getContentSettings,
  send = sendDiscord,
}) => ({
  // Free-form message (watchdog, daily summary). False without a webhook.
  async notify(content) {
    const settings = await getContentSettings();
    const webhook = await getSecret(settings.alerts.discordWebhookSecretKey);
    if (!webhook) return { sent: false, reason: "no_webhook" };
    await send(webhook, { content: String(content).slice(0, 1900) });
    return { sent: true };
  },

  async onEvent(event) {
    const format = EVENT_TEXT[event?.type];
    if (!format) return { sent: false, reason: "ignored" };
    const settings = await getContentSettings();
    const webhook = await getSecret(settings.alerts.discordWebhookSecretKey);
    if (!webhook) return { sent: false, reason: "no_webhook" };
    await send(webhook, {
      content: format(event, draftLink(settings, event.blog)).slice(0, 1900),
    });
    return { sent: true };
  },
});
