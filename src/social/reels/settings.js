import { createHash } from "node:crypto";
import { BlogToolError } from "../../services/mcp/errors.js";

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
export const RENDERER_VERSION = 1;

export const DEFAULT_REEL_CONFIG = Object.freeze({
  durationSec: DEFAULT_DURATION,
  effect: "none",
  background: "blur",
  fadeVideo: false,
  audio: null,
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
export const normalizeReelConfig = (input = {}, audio = null) => {
  const durationSec = number(input.durationSec, "durationSec", {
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
  return { durationSec, effect, background, fadeVideo, audio: clip };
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
