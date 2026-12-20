import { createHash } from "node:crypto";
import { BlogToolError } from "../../services/mcp/errors.js";
import {
  normalizeSlides,
  slidesDigest,
  totalDuration,
} from "../../content/creative/slides.js";
import { musicDigest, normalizeMusic } from "./music.js";

// Reel render settings for a social post: the video frame (1080x1920, 30 fps,
// H.264 + AAC 48 kHz in MP4 with fast start) and the audio clip taken from
// the Audio Library. Every field here is a render parameter: changing one
// gives a new configHash, which invalidates the rendered video and the
// post's approval (src/social/reels/reels.js).

export const REEL_WIDTH = 1080;
export const REEL_HEIGHT = 1920;
export const REEL_FPS = 30;
export const AUDIO_SAMPLE_RATE = 48000;
export const MIN_DURATION = 5;
export const MAX_DURATION = 90;
// Social media V2: 10 s still-image Reels (same picture throughout, no
// zoom, no video fade) are the default.
export const DEFAULT_DURATION = 10;
export const EFFECTS = ["none", "zoom_in", "zoom_out"];
export const BACKGROUNDS = ["blur", "dark", "light"];
export const MAX_VOLUME = 2;
export const MAX_FADE = 10;
// Bumped when the renderer's output changes for the same settings, so a
// stored video is never mistaken for one made by a newer renderer.
// 2: encoding profiles (capped bitrate, closed 2 s GOP, AAC-LC 128 kb/s,
// no edit lists) and the optional video-only silent Reel.
export const RENDERER_VERSION = 2;

// Encoding profiles (V3 M1). Meta's Reels spec (IG User Media reference):
// MP4, H.264 progressive, closed GOP, 4:2:0, 23-60 fps, max 25 Mb/s VBR,
// AAC up to 48 kHz, 1-2 channels, 128 kb/s, moov atom first, no edit lists.
// Standard is the default; Compatibility (lower bitrate, Main profile) and
// Fallback (720x1280) exist for videos Meta refuses (corrective renders are
// M2). The profile is a technical choice: it is not part of the config hash,
// so changing it never drops a post's approval.
export const AUDIO_BITRATE_KBPS = 128;
export const ENCODING_PROFILES = Object.freeze({
  standard: Object.freeze({
    id: "standard",
    width: 1080,
    height: 1920,
    fps: 30,
    crf: 20,
    maxrateKbps: 6000,
    bufsizeKbps: 12000,
    profile: "high",
    level: "4.1",
  }),
  compatibility: Object.freeze({
    id: "compatibility",
    width: 1080,
    height: 1920,
    fps: 30,
    crf: 23,
    maxrateKbps: 3000,
    bufsizeKbps: 6000,
    profile: "main",
    level: "4.0",
  }),
  fallback: Object.freeze({
    id: "fallback",
    width: 720,
    height: 1280,
    fps: 30,
    crf: 23,
    maxrateKbps: 2000,
    bufsizeKbps: 4000,
    profile: "main",
    level: "3.1",
  }),
});
export const PROFILE_IDS = Object.keys(ENCODING_PROFILES);
export const DEFAULT_PROFILE = "standard";
export const profileOf = (id) =>
  ENCODING_PROFILES[id] || ENCODING_PROFILES[DEFAULT_PROFILE];
// Meta's own Reel limits (our settings allow 5-90 s).
export const META_MIN_DURATION = 3;
export const META_MAX_DURATION = 15 * 60;
export const META_MAX_BYTES = 300 * 1024 * 1024;

// How a Reel gets its audio:
//   automatic - the server picks a licensed track; none fits -> silent Reel
//   manual    - a person picked the track (Audio Library)
//   none      - intentionally silent
export const AUDIO_MODES = ["automatic", "manual", "none"];
// A silent Reel carries a silent AAC track (default, most compatible) or no
// audio stream at all (video-only MP4).
export const SILENT_TRACKS = ["aac", "none"];
export const DEFAULT_SILENT_TRACK = "aac";

export const DEFAULT_REEL_CONFIG = Object.freeze({
  durationSec: DEFAULT_DURATION,
  effect: "none",
  background: "blur",
  fadeVideo: false,
  silentTrack: DEFAULT_SILENT_TRACK,
  audio: null,
  music: null,
});

const round2 = (value) => Math.round(value * 100) / 100;

const invalid = (field, message) =>
  new BlogToolError("VALIDATION_FAILED", message, { field });

const number = (value, field, { min, max, fallback }) => {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max)
    throw invalid(field, `${field} must be between ${min} and ${max}`);
  return round2(parsed);
};

// Validates the CRM's settings. `audio` is the AquaSocialAudio record the
// settings point at (or null); its duration bounds the trim.
// mode "slides": a multi-slide Reel; its length is the slides' total and
// each slide has its own motion (effect and background don't apply).
export const REEL_MODES = ["single", "slides"];
export const normalizeReelConfig = (input = {}, audio = null) => {
  const mode = input.mode ?? "single";
  if (!REEL_MODES.includes(mode))
    throw invalid("mode", `mode must be one of ${REEL_MODES.join(", ")}`);
  const slideSet =
    mode === "slides"
      ? normalizeSlides({
          slides: input.slides,
          transition: input.transition,
          layout: input.layout,
        })
      : null;
  const durationSec = slideSet
    ? number(
        totalDuration(slideSet.slides, slideSet.transition),
        "durationSec",
        {
          min: MIN_DURATION,
          max: MAX_DURATION,
          fallback: DEFAULT_DURATION,
        },
      )
    : number(input.durationSec, "durationSec", {
        min: MIN_DURATION,
        max: MAX_DURATION,
        fallback: DEFAULT_DURATION,
      });
  const effect = input.effect ?? DEFAULT_REEL_CONFIG.effect;
  if (!EFFECTS.includes(effect))
    throw invalid("effect", `effect must be one of ${EFFECTS.join(", ")}`);
  const background = input.background ?? DEFAULT_REEL_CONFIG.background;
  if (!BACKGROUNDS.includes(background))
    throw invalid(
      "background",
      `background must be one of ${BACKGROUNDS.join(", ")}`,
    );
  const fadeVideo =
    input.fadeVideo === undefined
      ? DEFAULT_REEL_CONFIG.fadeVideo
      : Boolean(input.fadeVideo);

  let clip = null;
  if (input.audio) {
    if (!audio)
      throw new BlogToolError(
        "AUDIO_NOT_FOUND",
        "That audio is not in the Audio Library",
        { field: "audio.audioId" },
      );
    const length = Number(audio.durationSec) || 0;
    const startSec = number(input.audio.startSec, "audio.startSec", {
      min: 0,
      max: Math.max(0, length - 0.5),
      fallback: 0,
    });
    const endSec = number(input.audio.endSec, "audio.endSec", {
      min: 0,
      max: length,
      fallback: length,
    });
    if (endSec - startSec < 0.5)
      throw invalid(
        "audio.endSec",
        "The selected part of the audio must be at least 0.5 seconds",
      );
    const fadeInSec = number(input.audio.fadeInSec, "audio.fadeInSec", {
      min: 0,
      max: MAX_FADE,
      fallback: 0,
    });
    const fadeOutSec = number(input.audio.fadeOutSec, "audio.fadeOutSec", {
      min: 0,
      max: MAX_FADE,
      fallback: 1,
    });
    clip = {
      audioId: String(audio._id),
      startSec,
      endSec,
      volume: number(input.audio.volume, "audio.volume", {
        min: 0,
        max: MAX_VOLUME,
        fallback: 1,
      }),
      loop: Boolean(input.audio.loop),
      fadeInSec,
      fadeOutSec,
    };
  }
  // Aureon Music: the silent video is rendered here and Aureon mixes the
  // track in (src/social/reels/music.js). Never together with a library
  // clip.
  const music = clip ? null : normalizeMusic(input.music);
  // Only meaningful without audio; a Reel with a track always has AAC.
  const silentTrack = clip
    ? DEFAULT_SILENT_TRACK
    : (input.silentTrack ?? DEFAULT_SILENT_TRACK);
  if (!SILENT_TRACKS.includes(silentTrack))
    throw invalid(
      "silentTrack",
      `silentTrack must be one of ${SILENT_TRACKS.join(", ")}`,
    );
  return {
    mode,
    ...(slideSet
      ? {
          slides: slideSet.slides,
          transition: slideSet.transition,
          layout: slideSet.layout,
        }
      : {}),
    durationSec,
    effect: slideSet ? "none" : effect,
    background,
    fadeVideo,
    silentTrack,
    audio: clip,
    music,
  };
};

// The Reel's audio mode, also for records saved before modes existed:
// autoAudio -> automatic, a picked track -> manual, otherwise none.
export const audioModeOf = (reel) => {
  if (AUDIO_MODES.includes(reel?.audioMode)) return reel.audioMode;
  if (reel?.autoAudio) return "automatic";
  return reel?.config?.audio?.audioId ? "manual" : "none";
};

// Stable hash of everything that shapes the video: settings, the picture,
// the audio file and the renderer version.
export const reelConfigHash = (config, { imageSha, audioSha }) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        v: RENDERER_VERSION,
        imageSha: imageSha || null,
        audioSha: audioSha || null,
        durationSec: config.durationSec,
        effect: config.effect,
        background: config.background,
        fadeVideo: config.fadeVideo,
        // Slide Reels only (absent for single ones: their hash is unchanged).
        ...(config.mode === "slides" ? { slides: slidesDigest(config) } : {}),
        silentTrack: config.audio
          ? null
          : config.silentTrack || DEFAULT_SILENT_TRACK,
        audio: config.audio
          ? {
              audioId: config.audio.audioId,
              startSec: config.audio.startSec,
              endSec: config.audio.endSec,
              volume: config.audio.volume,
              loop: config.audio.loop,
              fadeInSec: config.audio.fadeInSec,
              fadeOutSec: config.audio.fadeOutSec,
            }
          : null,
        // Aureon music (absent when none: older hashes are unchanged).
        ...(config.music ? { music: musicDigest(config.music) } : {}),
      }),
    )
    .digest("hex");

// The part of the clip that plays and how long it is in the video.
export const clipPlan = (config) => {
  const { audio, durationSec } = config;
  if (!audio) return null;
  const segment = round2(audio.endSec - audio.startSec);
  const audible = audio.loop ? durationSec : Math.min(segment, durationSec);
  const fadeIn = Math.min(audio.fadeInSec, audible / 2);
  const fadeOut = Math.min(audio.fadeOutSec, audible / 2);
  return { segment, audible: round2(audible), fadeIn, fadeOut };
};
