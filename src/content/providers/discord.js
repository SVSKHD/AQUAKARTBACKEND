import { LIMITS, fetchWithTimeout } from "../lib/timeout.js";
import {
  ProviderError,
  failure,
  notConfigured,
  readErrorBody,
  testResult,
} from "./result.js";

// Discord alerts through an incoming webhook stored in aqua-env.
export const sendDiscord = async (
  webhookUrl,
  { content, embeds } = {},
  { fetchImpl } = {},
) => {
  const response = await fetchWithTimeout(
    `${webhookUrl}?wait=true`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: String(content ?? "").slice(0, 2000),
        ...(embeds?.length ? { embeds: embeds.slice(0, 10) } : {}),
        // Never ping anyone from automated alerts.
        allowed_mentions: { parse: [] },
      }),
    },
    LIMITS.discord,
    "Discord webhook",
    { fetchImpl },
  );
  if (!response.ok) {
    const message = await readErrorBody(response);
    throw new ProviderError(
      "discord",
      `Discord ${response.status}: ${message || response.statusText}`,
      { status: response.status },
    );
  }
};

// Real request: posts a short test message to the channel.
export const testDiscord = async ({ getSecret, fetchImpl }) => {
  const startedAt = Date.now();
  const webhook = await getSecret("discord_webhook");
  if (!webhook)
    return notConfigured("discord", startedAt, ["the Discord webhook URL"]);
  try {
    await sendDiscord(
      webhook,
      { content: "Aquakart content automation: test alert from the CRM." },
      { fetchImpl },
    );
    return testResult(
      "discord",
      startedAt,
      true,
      "Test message posted to Discord",
    );
  } catch (error) {
    return failure("discord", startedAt, error);
  }
};
