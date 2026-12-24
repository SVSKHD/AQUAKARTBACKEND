import { z } from "zod";
import AquaEnv from "../models/aquaEnv.js";
import {
  ENCRYPTION_KEY_NAME,
  aquaEnvStore,
  decryptValue,
  maskValue,
  parseEncryptionKey,
} from "../services/aquaEnv.js";
import { isValidTimeZone } from "../utils/cron.js";
import { COMPLEXITIES, OPENAI_MODEL_IDS, QUALITIES } from "./images/pricing.js";

// Settings service for content automation. Everything lives in the existing
// encrypted "aqua-env" collection (src/services/aquaEnv.js) and is edited from
// the CRM "Content Automation" screen:
// - the settings object is one non-secret JSON entry, CONTENT_AUTOMATION
// - each provider credential is its own encrypted entry (SECRETS below)
// Pipeline code reads through getContentSettings()/getSecret() only, never
// process.env. Reads are cached for 60 s; any write here invalidates the cache
// and notifies onChange listeners (the scheduler rebuilds slot jobs from it).

export const SETTINGS_KEY = "CONTENT_AUTOMATION";
const CACHE_MS = 60 * 1000;
const MAX_SECRET_LENGTH = 4000;

export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5";

// name -> aqua-env entry. `shared` entries belong to other features too and
// are managed in Settings -> Environment, not from this screen.
export const SECRETS = Object.freeze({
  anthropic_api_key: {
    envKey: "CONTENT_ANTHROPIC_API_KEY",
    label: "Anthropic API key",
    provider: "anthropic",
    secret: true,
    validate: (value) => value.length >= 20 || "Looks too short for an API key",
  },
  anthropic_model: {
    envKey: "CONTENT_ANTHROPIC_MODEL",
    label: "Anthropic model",
    provider: "anthropic",
    secret: false,
    fallback: DEFAULT_ANTHROPIC_MODEL,
    validate: (value) =>
      /^[a-z0-9][a-z0-9.-]{2,80}$/.test(value) ||
      "Use a model id such as claude-haiku-5-5",
  },
  cloudflare_account_id: {
    envKey: "CONTENT_CLOUDFLARE_ACCOUNT_ID",
    label: "Cloudflare account ID",
    provider: "cloudflare",
    secret: true,
    validate: (value) =>
      /^[0-9a-f]{32}$/i.test(value) ||
      "A Cloudflare account ID is 32 hexadecimal characters",
  },
  cloudflare_api_token: {
    envKey: "CONTENT_CLOUDFLARE_API_TOKEN",
    label: "Cloudflare API token (Workers AI)",
    provider: "cloudflare",
    secret: true,
    validate: (value) => value.length >= 20 || "Looks too short for a token",
  },
  gemini_api_key: {
    envKey: "GEMINI_KEY",
    label: "Gemini API key",
    provider: "gemini",
    secret: true,
    shared: true,
  },
  // Image generation only (GPT Image 2.6). Claude writes all text.
  openai_api_key: {
    envKey: "CONTENT_OPENAI_API_KEY",
    label: "OpenAI API key (images)",
    provider: "openai",
    secret: true,
    validate: (value) =>
      /^sk-[A-Za-z0-9_-]{20,}$/.test(value) ||
      "Paste an OpenAI secret key (starts with sk-)",
  },
  // Aureon Music REST API (src/social/audio/aureonMusic.js): licensed music
  // for Reels. Backend only; the key and the Cloudflare Access service token
  // never reach the CRM (it sees the last four characters).
  aureon_music_base_url: {
    envKey: "AUREON_MUSIC_BASE_URL",
    label: "Aureon Music base URL",
    provider: "aureon",
    secret: false,
    validate: (value) =>
      /^https:\/\/[a-z0-9.-]+(:443)?(\/[A-Za-z0-9._~/-]*)?$/i.test(value) ||
      "Use the https base URL, e.g. https://api.example.com/api/v1/music",
  },
  aureon_music_api_key: {
    envKey: "AUREON_MUSIC_API_KEY",
    label: "Aureon Music API key",
    provider: "aureon",
    secret: true,
    validate: (value) =>
      /^amk_[A-Za-z0-9_-]{16,}$/.test(value) ||
      "Paste the Aquakart key issued by Aureon (starts with amk_)",
  },
  aureon_music_cf_client_id: {
    envKey: "AUREON_MUSIC_CF_ACCESS_CLIENT_ID",
    label: "Cloudflare Access client ID (optional)",
    provider: "aureon",
    secret: true,
    validate: (value) =>
      value.length >= 8 || "Looks too short for a service-token client ID",
  },
  aureon_music_cf_client_secret: {
    envKey: "AUREON_MUSIC_CF_ACCESS_CLIENT_SECRET",
    label: "Cloudflare Access client secret (optional)",
    provider: "aureon",
    secret: true,
    validate: (value) =>
      value.length >= 16 || "Looks too short for a service-token secret",
  },
  aureon_music_timeout_seconds: {
    envKey: "AUREON_MUSIC_TIMEOUT_SECONDS",
    label: "Aureon Music request timeout (seconds)",
    provider: "aureon",
    secret: false,
    fallback: "30",
    validate: (value) =>
      (/^\d{1,3}$/.test(value) && Number(value) >= 5 && Number(value) <= 120) ||
      "Use a whole number of seconds between 5 and 120",
  },
  discord_webhook: {
    envKey: "CONTENT_DISCORD_WEBHOOK",
    label: "Discord webhook URL",
    provider: "discord",
    secret: true,
    validate: (value) =>
      /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(
        value,
      ) ||
      "Paste the webhook URL from Discord (https://discord.com/api/webhooks/…)",
  },
});

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  timezone: "Asia/Kolkata",
  slots: [
    { name: "morning", prepareAt: "05:00", draftBy: "08:00" },
    { name: "afternoon", prepareAt: "09:00", draftBy: "12:00" },
    { name: "evening", prepareAt: "14:00", draftBy: "17:00" },
  ],
  dedupe: {
    topicCooldownDays: 90,
    titleSimilarity: 0.5,
    embeddingSimilarity: 0.85,
    embeddingModel: "@cf/baai/bge-base-en-v1.5",
  },
  bufferTarget: 5,
  // Topic mix: the share of daily blogs per product focus. Slot jobs get a
  // fixed focus from their slot's position (3 slots at 70/30: morning and
  // evening softeners/filters, afternoon RO); spare posts take the focus
  // furthest below its share. Topics are asked for and picked within the
  // focus; keywords also sort older topics saved without one.
  topicMix: {
    enabled: true,
    groups: [
      {
        id: "softeners-filters",
        label: "Water softeners, sand filters and iron filters",
        weight: 70,
        brief:
          "Water softeners, pressure sand filters, iron removal filters, whole-house and borewell water treatment, hard water and scaling problems",
        keywords: [
          "softener",
          "sand filter",
          "iron",
          "hard water",
          "hardness",
          "borewell",
          "bore well",
          "whole house",
          "scaling",
          "multimedia filter",
          "pressure filter",
          "salt",
          "resin",
        ],
      },
      {
        id: "ro",
        label: "RO water purifiers",
        weight: 30,
        brief:
          "RO water purifiers for drinking water: choosing, TDS, membranes, UV/UF, servicing and filter changes",
        keywords: [
          "ro",
          "ro purifier",
          "reverse osmosis",
          "water purifier",
          "tds",
          "membrane",
          "uv purifier",
          "drinking water",
        ],
      },
    ],
  },
  images: {
    mode: "svg",
    providerOrder: ["cloudflare", "gemini"],
    cloudflareModel: "@cf/black-forest-labs/flux-1-schnell",
    geminiModel: "gemini-2.5-flash-image",
    logo: {
      originalUrl:
        "https://res.cloudinary.com/aquakartproducts/image/upload/v1793926813/logo_nt2v92.png",
      whiteUrl:
        "https://res.cloudinary.com/aquakartproducts/image/upload/v1793926813/logo-white_rpvptt.png",
      widthPercent: 16,
      clearSpaceRatio: 0.25,
    },
  },
  alerts: { discordWebhookSecretKey: "discord_webhook" },
  // CRM link used in alerts; must contain {id}. Empty = no link.
  links: { crmDraftUrl: "" },
  // After each slot's blog draft: the same banner as a 1000x1000 Instagram
  // draft with a Claude caption, waiting for approval in CRM → Social Posts.
  // Nothing is posted automatically.
  // imageSource: "photo" = Claude describes a photo scene and the image
  // provider (imageGeneration below) makes a photo-realistic picture; the
  // text and the real logo are laid on top. "blog_illustration" = reuse the
  // slot's blog illustration (also the fallback when no photo can be made).
  // The older value "gemini_photo" is read as "photo". photoModel is the
  // Gemini model, used only when Gemini images are switched on.
  instagram: {
    squareDrafts: true,
    imageSource: "photo",
    photoModel: "gemini-2.5-flash-image",
  },
  // Paid image generation. OpenAI GPT Image 2.6 is the provider; it stays
  // OFF until the key is saved, tested and one smoke-test image approved.
  // While off (or without a key, or over budget) the pipeline makes
  // everything else and uses the free paths: Claude SVG for blog banners,
  // the blog illustration for Instagram posts; festival greetings wait as
  // "pending configuration".
  // - no automatic retries of a paid request, no fallback model, no premium
  //   escalation (premium is used only when a caller asks and it is on)
  // - budget: capUsd of totalUsd may be spent (application estimate, not the
  //   OpenAI balance); warning below warnBelowUsd; at most dailyLimit
  //   requests per day
  // - Gemini image generation is kept but off (geminiImagesEnabled)
  imageGeneration: {
    provider: "openai",
    openai: {
      enabled: false,
      model: "gpt-image-2.6-flare",
      premiumModel: "gpt-image-2.6-sunburst",
      premiumEnabled: false,
      quality: "medium",
      complexity: "medium",
      outputFormat: "webp",
      maxSizeKb: 1024,
      useFor: { blogBanners: true, instagram: true, festivals: true },
    },
    geminiImagesEnabled: false,
    budget: {
      totalUsd: 50,
      capUsd: 48,
      warnBelowUsd: 5,
      dailyLimit: 10,
      weeklyUsd: null,
      monthlyUsd: null,
    },
  },
  // Social media V2 (image Reels + Stories). Nothing here publishes on its
  // own: every post still needs a person's approval in the CRM, and a
  // scheduled time only applies to a post a person scheduled.
  // - reels.automatic: automation drafts become 10 s still-image Reels
  //   (1080x1920) with audio picked from the Audio Library; false keeps the
  //   older square picture drafts
  // - reels.allowSilentPublish: silent Reels (on by default since V3 M1).
  //   Automatic Reels use a licensed track when one fits and otherwise go
  //   out silent; "No audio" Reels are silent on purpose. Switching it off
  //   makes Reels without a track wait for audio instead
  // - reels.silentTrack: a silent Reel carries a silent AAC track ("aac",
  //   most compatible) or no audio stream at all ("none", video-only MP4)
  // - reels.profile: the encoding profile new videos use (standard 1080x1920
  //   6 Mb/s; compatibility 3 Mb/s; fallback 720x1280 2 Mb/s)
  // - reels.shareToFeed: a published Reel also shows in the profile grid
  // - publishTimes: suggested publish time (Asia/Kolkata) per blog slot,
  //   offered by "Approve and schedule"
  // - audio.providerOrder: where the permanent Audio Library lives; the
  //   first healthy provider stores new files (aureon = the server's disk)
  // - audio.importHosts: hosts audio may be imported from by URL (licensed
  //   sources only, https)
  // - cleanup: deletes temporary Cloudinary social media after the Reel and
  //   the Story are both verified; dryRun reports without deleting. The
  //   weekly reconciliation's schedule is the "social-media-cleanup" job in
  //   CRM → Jobs (default Sunday 02:00 IST)
  // - seo.competitors: Instagram business usernames read through Meta's
  //   Business Discovery API (empty username = not researched)
  // - reels.slides: automatic blog Reels as 2-3 slides (slide 1: headline
  //   and its answer; then practical points). slideSec is each slide's
  //   length (null: 7 s for 2 slides, 5.5 s for 3); extraPictures lets a
  //   value slide get its own GPT Image photo when no close-up of the first
  //   photo fits (one paid picture, within the budget and daily limit).
  //   Off: the single-picture Reel.
  social: {
    reels: {
      slides: {
        enabled: true,
        count: 2,
        slideSec: null,
        transition: "mask_reveal",
        transitionSec: 0.8,
        extraPictures: true,
      },
      automatic: true,
      durationSec: 10,
      audioFade: true,
      allowSilentPublish: true,
      silentTrack: "aac",
      profile: "standard",
      publishStory: true,
      shareToFeed: true,
    },
    publishTimes: { morning: "09:30", afternoon: "13:30", evening: "18:30" },
    // Threads: when crossPost is on, every post published to Instagram (picture
    // or Reel) is also posted to the connected Threads account with the same
    // caption (shortened to 500 characters when needed). Off by default; a
    // post's own "Also post to Threads" tick wins.
    threads: { crossPost: false },
    // Master switch for automatic publishing (docs/SOCIAL_AUTOPUBLISH.md):
    // an MCP client with social:autopublish may then publish a post without
    // a person approving it, now or at a set time. Off: every post waits for
    // approval in the CRM, and automatic posts already waiting go back to
    // review instead of being published.
    autoPublish: { enabled: false },
    // Creative system v2 (src/content/creative): Claude's creative direction,
    // the editorial navy layout, catalogue photos as references and a visual
    // check before a picture becomes a post. maxImageTries: paid pictures a
    // job may make when the check rejects one (each inside the image budget
    // and daily limit; 1 = never a second picture).
    // layout "cinematic" (composition v4): rounded photo card, info row with
    // headline, aquakart.co.in and the logo, 10 % logo watermark, text at
    // most 15 % of the picture; "editorial": the older navy band.
    creative: {
      editorial: true,
      layout: "cinematic",
      productReferences: true,
      visualCheck: true,
      maxImageTries: 2,
    },
    audio: { providerOrder: ["aureon", "cloudinary"], importHosts: [] },
    // Music for Reels (src/social/reels/music.js). provider "aureon": new
    // automatic Reels get licensed music from the Aureon Music API (the
    // silent Reel is rendered here, then Aureon mixes a recommended track
    // into it without changing the picture); "library": the older Audio
    // Library pick. autoSelect off: automatic Reels stay silent unless a
    // person picks a track. silentFallback on: when Aureon has no track,
    // refuses the key, is down or fails the mix, the silent Reel is used;
    // off: the render fails with the reason (Render again retries). Approved
    // posts never wait for music: the video is final before approval.
    // renderWaitSec: how long one mix may take before the silent Reel is
    // used. brandTone is sent to Aureon's recommender.
    music: {
      provider: "aureon",
      autoSelect: true,
      silentFallback: true,
      renderWaitSec: 300,
      volume: 1,
      brandTone: "premium, calm, trustworthy",
    },
    cleanup: {
      enabled: true,
      dryRun: true,
      graceDays: 7,
    },
    seo: {
      enabled: true,
      maxHashtags: 12,
      location: "Hyderabad",
      competitors: [
        { name: "KENT", username: "" },
        { name: "Pentair", username: "" },
        { name: "Ion Exchange", username: "" },
        { name: "ZeroB", username: "" },
        { name: "Aquaguard", username: "" },
      ],
    },
  },
  // Festival greeting posts: one Instagram DRAFT per festival, made
  // leadDays before the date and planned for postAt on the day. Dates move
  // every year (lunar calendar): check them in the CRM.
  festivals: {
    enabled: true,
    leadDays: 2,
    postAt: "08:00",
    list: [
      { name: "Christmas", date: "2026-12-25", enabled: true },
      { name: "New Year", date: "2027-01-01", enabled: true },
      { name: "Makar Sankranti", date: "2027-01-14", enabled: true },
      { name: "Republic Day", date: "2027-01-26", enabled: true },
      { name: "World Water Day", date: "2027-03-22", enabled: true },
      { name: "Holi", date: "2027-03-22", enabled: true },
      { name: "Ugadi", date: "2027-04-07", enabled: true },
      { name: "Independence Day", date: "2027-08-15", enabled: true },
      { name: "Dussehra", date: "2027-10-09", enabled: true },
      { name: "Diwali", date: "2027-10-29", enabled: true },
    ],
  },
});

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const realDate = (value) => {
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
};
// Kinds of occasions shown in the Content Calendar.
export const FESTIVAL_CATEGORIES = Object.freeze([
  "national",
  "hindu",
  "telangana",
  "andhra_pradesh",
  "religious",
  "international",
  "business",
  "custom",
]);

// Festival name -> job slot ("fest-makar-sankranti").
export const festivalSlot = (name) =>
  `fest-${String(name)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)}`;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutes = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .refine((value) => {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  }, "Must be an https URL");

const slotSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9-]{0,23}$/, "Lowercase letters, digits and hyphens"),
  prepareAt: z.string().regex(TIME, "Use HH:MM (24-hour)"),
  draftBy: z.string().regex(TIME, "Use HH:MM (24-hour)"),
});

export const settingsSchema = z
  .strictObject({
    enabled: z.boolean(),
    timezone: z
      .string()
      .refine((value) => isValidTimeZone(value), "Unknown time zone"),
    slots: z.array(slotSchema).min(1).max(6),
    dedupe: z.strictObject({
      topicCooldownDays: z.number().int().min(0).max(365),
      titleSimilarity: z.number().min(0.1).max(1),
      embeddingSimilarity: z.number().min(0.5).max(1),
      embeddingModel: z.string().trim().min(3).max(120),
    }),
    bufferTarget: z.number().int().min(0).max(20),
    topicMix: z.strictObject({
      enabled: z.boolean(),
      groups: z
        .array(
          z.strictObject({
            id: z
              .string()
              .trim()
              .regex(
                /^[a-z][a-z0-9-]{0,39}$/,
                "Lowercase letters, digits and hyphens",
              ),
            label: z.string().trim().min(2).max(80),
            weight: z.number().int().min(0).max(100),
            brief: z.string().trim().max(300),
            keywords: z.array(z.string().trim().min(2).max(40)).max(30),
          }),
        )
        .min(1)
        .max(6)
        .refine(
          (groups) => new Set(groups.map((g) => g.id)).size === groups.length,
          "Each focus needs its own id",
        )
        .refine(
          (groups) => groups.some((g) => g.weight > 0),
          "At least one focus needs a share above 0",
        ),
    }),
    images: z.strictObject({
      mode: z.enum(["svg", "illustration"]),
      providerOrder: z
        .array(z.enum(["cloudflare", "gemini"]))
        .min(1)
        .max(2)
        .refine(
          (list) => new Set(list).size === list.length,
          "Providers must not repeat",
        ),
      cloudflareModel: z.string().trim().min(3).max(120),
      geminiModel: z.string().trim().min(3).max(120),
      logo: z.strictObject({
        originalUrl: httpsUrl,
        whiteUrl: httpsUrl,
        // Brand rule: logo is 15-20% of the image width.
        widthPercent: z.number().min(15).max(20),
        // Brand rule: clear space of at least 1/4 of the logo height.
        clearSpaceRatio: z.number().min(0.25).max(1),
      }),
    }),
    alerts: z.strictObject({
      discordWebhookSecretKey: z.enum(
        Object.keys(SECRETS).filter((name) => name === "discord_webhook"),
      ),
    }),
    links: z.strictObject({
      crmDraftUrl: z.union([
        z.literal(""),
        httpsUrl.refine(
          (value) => value.includes("{id}"),
          "Must contain {id}, e.g. https://admin.example.com/blogs/{id}",
        ),
      ]),
    }),
    instagram: z.strictObject({
      squareDrafts: z.boolean(),
      imageSource: z
        .enum(["photo", "gemini_photo", "blog_illustration"])
        .transform((value) => (value === "gemini_photo" ? "photo" : value)),
      photoModel: z.string().trim().min(3).max(120),
    }),
    imageGeneration: z.strictObject({
      provider: z.enum(["openai", "gemini"]),
      openai: z.strictObject({
        enabled: z.boolean(),
        model: z.enum(OPENAI_MODEL_IDS),
        premiumModel: z.enum(OPENAI_MODEL_IDS),
        premiumEnabled: z.boolean(),
        quality: z.enum(QUALITIES),
        complexity: z.enum(COMPLEXITIES),
        outputFormat: z.enum(["webp", "jpeg", "png"]),
        maxSizeKb: z.number().int().min(200).max(4096),
        useFor: z.strictObject({
          blogBanners: z.boolean(),
          instagram: z.boolean(),
          festivals: z.boolean(),
        }),
      }),
      geminiImagesEnabled: z.boolean(),
      budget: z.strictObject({
        totalUsd: z.number().min(1).max(10000),
        capUsd: z.number().min(0).max(10000),
        warnBelowUsd: z.number().min(0).max(10000),
        dailyLimit: z.number().int().min(0).max(100),
        // Optional hard limits per calendar week (Monday-Sunday) and month in
        // the business time zone; null = no limit beyond the cap.
        weeklyUsd: z.number().min(0).max(10000).nullable(),
        monthlyUsd: z.number().min(0).max(10000).nullable(),
      }),
    }),
    social: z.strictObject({
      reels: z.strictObject({
        automatic: z.boolean(),
        durationSec: z.number().int().min(5).max(90),
        audioFade: z.boolean(),
        allowSilentPublish: z.boolean(),
        silentTrack: z.enum(["aac", "none"]),
        profile: z.enum(["standard", "compatibility", "fallback"]),
        publishStory: z.boolean(),
        shareToFeed: z.boolean(),
        slides: z.strictObject({
          enabled: z.boolean(),
          count: z.number().int().min(2).max(3),
          slideSec: z.number().min(3).max(10).nullable(),
          transition: z.enum([
            "crossfade",
            "fade_navy",
            "slide",
            "mask_reveal",
            "wipe_up",
            "cut",
          ]),
          transitionSec: z.number().min(0.3).max(1.2),
          extraPictures: z.boolean(),
        }),
      }),
      threads: z.strictObject({
        crossPost: z.boolean(),
      }),
      autoPublish: z.strictObject({
        enabled: z.boolean(),
      }),
      publishTimes: z.record(
        z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
        z.string().regex(TIME, "Use HH:MM (24-hour)"),
      ),
      audio: z.strictObject({
        providerOrder: z
          .array(z.enum(["aureon", "cloudinary"]))
          .min(1)
          .max(2)
          .refine(
            (list) => new Set(list).size === list.length,
            "Providers must not repeat",
          ),
        importHosts: z
          .array(
            z
              .string()
              .trim()
              .toLowerCase()
              .regex(
                /^(?=.{3,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/,
                "Use a host name like cdn.example.com",
              ),
          )
          .max(20),
      }),
      music: z.strictObject({
        provider: z.enum(["aureon", "library"]),
        autoSelect: z.boolean(),
        silentFallback: z.boolean(),
        renderWaitSec: z.number().int().min(60).max(600),
        volume: z.number().min(0.1).max(2),
        brandTone: z.string().trim().max(200),
      }),
      creative: z.strictObject({
        editorial: z.boolean(),
        layout: z.enum(["cinematic", "editorial"]),
        productReferences: z.boolean(),
        visualCheck: z.boolean(),
        maxImageTries: z.number().int().min(1).max(3),
      }),
      cleanup: z.strictObject({
        enabled: z.boolean(),
        dryRun: z.boolean(),
        graceDays: z.number().int().min(1).max(90),
      }),
      seo: z.strictObject({
        enabled: z.boolean(),
        maxHashtags: z.number().int().min(3).max(30),
        location: z.string().trim().max(60),
        competitors: z
          .array(
            z.strictObject({
              name: z.string().trim().min(2).max(60),
              username: z
                .string()
                .trim()
                .regex(/^$|^[A-Za-z0-9._]{1,30}$/, "Instagram username only"),
            }),
          )
          .max(20),
      }),
    }),
    festivals: z.strictObject({
      enabled: z.boolean(),
      leadDays: z.number().int().min(1).max(7),
      postAt: z.string().regex(TIME, "Use HH:MM (24-hour)"),
      list: z
        .array(
          z.strictObject({
            name: z
              .string()
              .trim()
              .min(2)
              .max(60)
              .refine(
                (value) => festivalSlot(value) !== "fest-",
                "Use letters or digits in the name",
              ),
            date: z
              .string()
              .regex(DATE, "Use YYYY-MM-DD")
              .refine(realDate, "Not a real date"),
            enabled: z.boolean(),
            // Optional hint for Claude, e.g. "Telangana harvest festival".
            note: z.string().trim().max(200).optional(),
            // Content Calendar: what kind of occasion it is, and whether the
            // date repeats every year ("fixed", e.g. Republic Day) or is
            // only this date ("once": lunar festivals get a date per year).
            category: z.enum(FESTIVAL_CATEGORIES).optional(),
            recurrence: z.enum(["once", "fixed"]).optional(),
            // Per-festival overrides of leadDays / postAt above.
            leadDays: z.number().int().min(1).max(7).optional(),
            postAt: z.string().regex(TIME, "Use HH:MM (24-hour)").optional(),
            // Creative style for Claude, e.g. "warm family moment at dusk".
            style: z.string().trim().max(120).optional(),
            // Where the date was checked (e.g. "Telangana govt holiday list 2027").
            dateSource: z.string().trim().max(200).optional(),
          }),
        )
        .max(80),
    }),
  })
  .superRefine((settings, ctx) => {
    const { budget } = settings.imageGeneration;
    if (budget.capUsd > budget.totalUsd)
      ctx.addIssue({
        code: "custom",
        path: ["imageGeneration", "budget", "capUsd"],
        message: "The spending cap cannot be above the total budget",
      });
    if (budget.warnBelowUsd > budget.capUsd)
      ctx.addIssue({
        code: "custom",
        path: ["imageGeneration", "budget", "warnBelowUsd"],
        message: "The warning level cannot be above the spending cap",
      });
    // One greeting per festival and date: the same name twice on one date
    // would be the same post.
    const festivals = new Set();
    settings.festivals.list.forEach((festival, index) => {
      const key = `${festival.date}:${festivalSlot(festival.name)}`;
      if (festivals.has(key))
        ctx.addIssue({
          code: "custom",
          path: ["festivals", "list", index, "name"],
          message: `"${festival.name}" is listed twice on ${festival.date}`,
        });
      festivals.add(key);
    });
    const names = new Set();
    settings.slots.forEach((slot, index) => {
      if (names.has(slot.name))
        ctx.addIssue({
          code: "custom",
          path: ["slots", index, "name"],
          message: `Slot name "${slot.name}" is used twice`,
        });
      names.add(slot.name);
      if (minutes(slot.prepareAt) >= minutes(slot.draftBy))
        ctx.addIssue({
          code: "custom",
          path: ["slots", index, "prepareAt"],
          message: "prepareAt must be earlier than draftBy on the same day",
        });
    });
  });

export class ContentSettingsError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Objects merge key by key; arrays and scalars replace.
export const mergeSettings = (base, patch) => {
  if (!isPlainObject(patch)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] =
      isPlainObject(value) && isPlainObject(base?.[key])
        ? mergeSettings(base[key], value)
        : value;
  }
  return out;
};

const formatIssues = (issues) =>
  issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));

export const validateSettings = (value) => {
  const parsed = settingsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = formatIssues(parsed.error.issues);
  // field path -> message, the shape CRM clients read from error.details.
  const details = {};
  for (const issue of issues) details[issue.path || "(root)"] ??= issue.message;
  throw new ContentSettingsError(
    "SETTINGS_INVALID",
    `Invalid settings: ${issues.map((i) => `${i.path || "(root)"} ${i.message}`).join("; ")}`,
    400,
    details,
  );
};

const clone = (value) => structuredClone(value);

export const createContentSettings = ({
  model = AquaEnv,
  store = aquaEnvStore,
  env = process.env,
  now = () => Date.now(),
  cacheMs = CACHE_MS,
} = {}) => {
  let settingsCache = null;
  const secretCache = new Map();
  const listeners = new Set();

  // Only the bootstrap encryption key comes from the server environment.
  const encryptionKey = () => {
    try {
      return parseEncryptionKey(env[ENCRYPTION_KEY_NAME]);
    } catch {
      return null;
    }
  };

  const readStored = async (envKey) => {
    const doc = await model.findOne({ key: envKey }).lean();
    if (!doc) return { exists: false, plain: null, readable: false, doc: null };
    const key = encryptionKey();
    if (!key) return { exists: true, plain: null, readable: false, doc };
    try {
      return {
        exists: true,
        plain: decryptValue(doc.key, doc.value, key),
        readable: true,
        doc,
      };
    } catch {
      return { exists: true, plain: null, readable: false, doc };
    }
  };

  const definitionOf = (name) => {
    const definition = Object.hasOwn(SECRETS, name) ? SECRETS[name] : null;
    if (!definition)
      throw new ContentSettingsError(
        "UNKNOWN_SECRET",
        `Unknown secret "${name}"`,
        404,
      );
    return definition;
  };

  const invalidate = () => {
    settingsCache = null;
    secretCache.clear();
  };

  const notify = async (change) => {
    for (const listener of listeners) {
      try {
        await listener(change);
      } catch (error) {
        console.error(
          "content-automation: settings listener failed:",
          error?.message,
        );
      }
    }
  };

  const loadSettings = async () => {
    const stored = await readStored(SETTINGS_KEY);
    if (!stored.exists)
      return { settings: clone(DEFAULT_SETTINGS), stored: false };
    if (!stored.readable)
      throw new ContentSettingsError(
        "SETTINGS_UNREADABLE",
        `${SETTINGS_KEY} could not be decrypted with the current encryption key`,
        500,
      );
    let parsed;
    try {
      parsed = JSON.parse(stored.plain);
    } catch {
      throw new ContentSettingsError(
        "SETTINGS_INVALID",
        `${SETTINGS_KEY} is not valid JSON`,
        500,
      );
    }
    // Stored values sit on top of the defaults, so settings added in later
    // releases get their default until someone saves them.
    return {
      settings: validateSettings(
        mergeSettings(clone(DEFAULT_SETTINGS), parsed),
      ),
      stored: true,
      updatedAt: stored.doc.updatedAt ?? null,
    };
  };

  return {
    invalidate,

    // listener({ type: "settings" | "secret", name? }) after every write.
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async getContentSettingsInfo() {
      if (settingsCache && settingsCache.expires > now())
        return clone(settingsCache.value);
      const value = await loadSettings();
      settingsCache = { value, expires: now() + cacheMs };
      return clone(value);
    },

    async getContentSettings() {
      return (await this.getContentSettingsInfo()).settings;
    },

    // Plain value, or null when not stored. Models fall back to the default.
    async getSecret(name) {
      const definition = definitionOf(name);
      const cached = secretCache.get(name);
      if (cached && cached.expires > now()) return cached.value;
      const stored = await readStored(definition.envKey);
      if (stored.exists && !stored.readable)
        throw new ContentSettingsError(
          "SECRET_UNREADABLE",
          `${definition.envKey} could not be decrypted with the current encryption key`,
          500,
        );
      const value = stored.plain?.trim() || definition.fallback || null;
      secretCache.set(name, { value, expires: now() + cacheMs });
      return value;
    },

    // Masked view for the CRM; never returns a secret value.
    async secretStatus() {
      const result = [];
      for (const [name, definition] of Object.entries(SECRETS)) {
        const stored = await readStored(definition.envKey);
        let value = null;
        if (stored.readable)
          value = definition.secret ? maskValue(stored.plain) : stored.plain;
        result.push({
          name,
          envKey: definition.envKey,
          label: definition.label,
          provider: definition.provider,
          secret: definition.secret,
          shared: Boolean(definition.shared),
          configured: stored.exists,
          readable: stored.readable,
          value,
          defaultValue: definition.fallback ?? null,
          updatedAt: stored.doc?.updatedAt ?? null,
        });
      }
      return result;
    },

    async saveContentSettings(patch, actorId = null) {
      if (!isPlainObject(patch))
        throw new ContentSettingsError(
          "SETTINGS_INVALID",
          "Settings must be an object",
        );
      let current;
      try {
        ({ settings: current } = await loadSettings());
      } catch (error) {
        // A broken stored record (edited by hand) must stay fixable here.
        if (error?.code !== "SETTINGS_INVALID") throw error;
        current = clone(DEFAULT_SETTINGS);
      }
      const next = validateSettings(mergeSettings(current, patch));
      await store.set(
        SETTINGS_KEY,
        {
          value: JSON.stringify(next),
          secret: false,
          description: "Content automation settings (CRM: Content Automation)",
        },
        actorId,
      );
      invalidate();
      await notify({ type: "settings" });
      return { previous: current, settings: next };
    },

    async setSecret(name, rawValue, actorId = null) {
      const definition = definitionOf(name);
      if (definition.shared)
        throw new ContentSettingsError(
          "SHARED_SECRET",
          `${definition.envKey} is shared with other features; change it in Settings → Environment.`,
          409,
        );
      if (typeof rawValue !== "string" || !rawValue.trim())
        throw new ContentSettingsError("INVALID_VALUE", "value is required");
      const value = rawValue.trim();
      if (value.length > MAX_SECRET_LENGTH || /\s/.test(value))
        throw new ContentSettingsError(
          "INVALID_VALUE",
          "value must be a single line without spaces",
        );
      const verdict = definition.validate ? definition.validate(value) : true;
      if (verdict !== true)
        throw new ContentSettingsError("INVALID_VALUE", verdict);
      const result = await store.set(
        definition.envKey,
        {
          value,
          secret: definition.secret,
          description: `Content automation: ${definition.label}`,
        },
        actorId,
      );
      invalidate();
      await notify({ type: "secret", name });
      return { created: result.created };
    },

    async removeSecret(name) {
      const definition = definitionOf(name);
      if (definition.shared)
        throw new ContentSettingsError(
          "SHARED_SECRET",
          `${definition.envKey} is shared with other features; change it in Settings → Environment.`,
          409,
        );
      await store.remove(definition.envKey);
      invalidate();
      await notify({ type: "secret", name });
    },
  };
};

export const contentSettings = createContentSettings();
export const getContentSettings = () => contentSettings.getContentSettings();
export const getSecret = (name) => contentSettings.getSecret(name);
