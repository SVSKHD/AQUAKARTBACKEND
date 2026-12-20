import { testAnthropic } from "./anthropic.js";
import { testAureon } from "./aureon.js";
import { testCloudflare } from "./cloudflare.js";
import { testGemini } from "./gemini.js";
import { testDiscord } from "./discord.js";
import { testOpenAI } from "./openai.js";

// Provider "Test" buttons in the CRM. Each makes one tiny real call and
// resolves to { provider, ok, message, durationMs, detail? }; none throw.
export const PROVIDER_TESTS = Object.freeze({
  anthropic: testAnthropic,
  cloudflare: testCloudflare,
  gemini: testGemini,
  openai: testOpenAI,
  discord: testDiscord,
  aureon: testAureon,
});

export const PROVIDERS = Object.keys(PROVIDER_TESTS);
