import "../../config.js";
import mongoose from "mongoose";
import { contentSettings } from "../content/settings.js";
import { createBlogDeps } from "../content/channels/blog/deps.js";
import { buildPhotoPrompt, imageHash } from "../content/lib/photo.js";
import { renderPhotoSquare } from "../content/lib/banner.js";
import { testOpenAI } from "../content/providers/openai.js";

// Controlled smoke test for OpenAI image generation (GPT Image 2.6 Flare).
//
//   npm run images:smoke            dry run: checks the setup, prints the
//                                   estimate; sends NOTHING to OpenAI
//   npm run images:smoke -- --confirm
//                                   makes exactly ONE image, adds the real
//                                   Aquakart logo, records usage and cost,
//                                   and creates ONE Instagram DRAFT for
//                                   review in CRM → Social Posts
//
// It never publishes. Running it again on the same day reuses the stored
// picture (ledger key smoke:<date>) instead of paying again. It works while
// OpenAI images are still switched off in settings (that is the point: it
// is the check before switching them on); the key, the budget cap and the
// daily limit still apply. The key is never printed.

const confirm = process.argv.includes("--confirm");
const SCENE =
  "A bright, modern Hyderabad kitchen in soft morning light: a glass of clear water on a clean quartz counter next to a stainless-steel tap, a few green herbs nearby";
const CAPTION = [
  "Clear water, every morning. 💧",
  "",
  "Hard water leaves white spots on taps and glassware. The right water softener or RO setup keeps your kitchen sparkling.",
  "",
  "Talk to us about the right fit for your home.",
  "#AquaKart #HardWater #WaterSoftener #Hyderabad #CleanWater",
].join("\n");

const line = (label, value) => console.log(`${label.padEnd(22)} ${value}`);

await mongoose.connect(process.env.DB_URL);
let exitCode = 0;
try {
  const settings = await contentSettings.getContentSettings();
  const getSecret = (name) => contentSettings.getSecret(name);
  const deps = createBlogDeps({
    getSecret,
    getSettings: () => contentSettings.getContentSettings(),
  });
  const images = deps.imageService;

  console.log("1. Configuration");
  const status = await images.validateConfig();
  line("provider", status.provider);
  line("model", `${status.model} (${status.modelLabel})`);
  line("quality / complexity", `${status.quality} / ${status.complexity}`);
  line("switched on", status.enabled ? "yes" : "no (smoke test still runs)");
  line("API key", status.keySet ? "set (hidden)" : "NOT SET");
  line(
    "budget (app estimate)",
    `$${status.budget.spentUsd.toFixed(4)} spent, $${status.budget.remainingUsd.toFixed(2)} left of the $${status.budget.capUsd} cap`,
  );
  line(
    "today",
    `${status.budget.usedToday} of ${status.budget.dailyLimit} requests`,
  );
  if (!status.keySet) {
    console.log(
      "\nAdd the key in CRM → Blog Automation → Settings → Providers & keys → OpenAI API key, then run this again.",
    );
    exitCode = 2;
  } else {
    const check = await testOpenAI({
      getSecret,
      getContentSettings: async () => settings,
    });
    line("model access", check.ok ? "OK" : `FAILED: ${check.message}`);
    if (!check.ok) exitCode = 3;
  }

  const prompt = buildPhotoPrompt({ scene: SCENE });
  const estimate = await images.estimate({ prompt, size: "1024x1024" });
  line("estimate", `$${estimate.usd.toFixed(4)} (upper bound, 1024x1024)`);

  if (exitCode === 0 && !confirm) {
    console.log(
      "\nDry run: nothing was sent to OpenAI. Add --confirm to make ONE image and ONE Instagram draft.",
    );
  } else if (exitCode === 0) {
    const today = status.budget.today;
    console.log("\n2. One image from OpenAI");
    const raw = await images.generate({
      key: `smoke:${today}`,
      purpose: "smoke_test",
      prompt,
      size: "1024x1024",
      ignoreSwitch: true,
    });
    line("ledger key", raw.key);
    line("reused", raw.reused ? "yes (no new charge)" : "no");
    line(
      "cost",
      `$${Number(raw.costUsd).toFixed(4)} (from ${raw.usage ? "usage" : "estimate"})`,
    );
    line("raw image", raw.url);

    console.log("\n3. Real logo on top (never redrawn)");
    const logo = await deps.loadLogo(settings.images.logo.whiteUrl);
    const square = await renderPhotoSquare({
      photo: raw.buffer,
      logo,
      eyebrow: "AQUAKART",
      headline: "Clear water, every morning",
      subline: "Softeners and RO purifiers for Hyderabad homes",
      widthPercent: settings.images.logo.widthPercent,
      clearSpaceRatio: settings.images.logo.clearSpaceRatio,
    });
    line(
      "branded",
      `${square.width}x${square.height}, ${Math.round(square.bytes / 1024)} KB`,
    );
    line("picture hash", await imageHash(raw.buffer));

    console.log("\n4. Instagram DRAFT (not published)");
    const { media } = await deps.drafts.uploadBanner({
      buffer: square.buffer,
      idempotencyKey: `smoke:${today}:media`,
    });
    const { post } = await deps.social.createDraft({
      mediaId: media.mediaId,
      title: `OpenAI smoke test ${today}`,
      platforms: ["instagram"],
      caption: CAPTION,
      altText:
        "A glass of clear water on a kitchen counter next to a steel tap, with the Aquakart logo",
      notes:
        "Smoke test of OpenAI image generation. Review the picture; reject or delete it if it is not good enough. Never posted automatically.",
      origin: {
        imageProvider: "openai",
        imageModel: raw.model,
      },
      idempotencyKey: `smoke:${today}:social`,
    });
    line("draft", `${post.postId} (${post.status})`);
    console.log(
      "\nDone. Nothing was published. Review it in CRM → Social Posts. When it looks right, switch on OpenAI images in Blog Automation → Settings.",
    );
  }
} catch (error) {
  console.error(
    `\nSmoke test failed: ${error.code ? `[${error.code}] ` : ""}${error.message}`,
  );
  if (error.code === "ORG_VERIFICATION_REQUIRED")
    console.error(
      "OpenAI asks for organization verification before GPT Image models: platform.openai.com → Settings → Organization → Verify.",
    );
  if (error.code === "UNCERTAIN_OUTCOME")
    console.error(
      "Check platform.openai.com → Usage, then resolve the request in the CRM before trying again.",
    );
  exitCode = 1;
} finally {
  await mongoose.disconnect();
}
process.exit(exitCode);
