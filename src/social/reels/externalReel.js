import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { BlogToolError } from "../../services/mcp/errors.js";
import { FONTS } from "../../content/lib/banner.js";
import {
  AUDIO_BITRATE_KBPS,
  AUDIO_SAMPLE_RATE,
  DEFAULT_PROFILE,
  META_MIN_DURATION,
  profileOf,
} from "./settings.js";
import {
  FFMPEG,
  MAX_VIDEO_BYTES,
  checkReelProbe,
  measureVolume,
  outputArgs,
  probeFile,
  probeKeyframes,
  runProcess,
} from "./ffmpeg.js";

// Finished Reels made outside Aquakart (e.g. by Claude Code with its own
// animation, voice-over, subtitles, music and sound effects) and sent
// through MCP. The video is used as it is: it is never replaced by the
// single-picture renderer. The server only
//   1. checks the file as sent (MP4, H.264, upright 9:16 at least 720x1280,
//      3 s to the limit, 23-60 fps, audio optional),
//   2. puts the official Aquakart logo (the real file from Settings →
//      images.logo, never generated or redrawn; its proportions and colours
//      kept) and "aquakart.co.in" on it for the whole video, inside the
//      Reels safe area,
//   3. encodes the result to the Reels profile (1080x1920, 30 fps CFR, H.264
//      High, fast start); the audio is copied when it already meets Meta's
//      spec (AAC-LC 48 kHz, 1-2 channels, ≤128 kb/s), otherwise encoded,
//   4. checks the result like a rendered Reel (checkReelProbe) and makes a
//      cover picture from it.
// Branding is required: if the logo can't be loaded or applied the import
// fails (BRANDING_UNAVAILABLE / RENDER_INVALID) and nothing is stored.

export const DOMAIN = "aquakart.co.in";
export const SOURCE_MIN = Object.freeze({ width: 720, height: 1280 });
export const SOURCE_MAX = Object.freeze({ width: 2160, height: 3840 });
export const SOURCE_FPS = Object.freeze({ min: 23, max: 60 });
export const DEFAULT_MAX_SECONDS = 90;
// Reels safe area at 1080x1920: Instagram's header covers the top, the
// caption, buttons and audio row cover the bottom and the right.
export const SAFE_AREA = Object.freeze({
  top: 250,
  bottom: 420,
  left: 64,
  right: 160,
});
const BRAND_PLATE = "rgba(11,27,46,0.62)";

const round2 = (value) => Math.round(value * 100) / 100;
const rate = (value) => {
  const [num, den] = String(value || "0/1")
    .split("/")
    .map(Number);
  return den ? num / den : Number(num) || 0;
};
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const rotationOf = (stream) => {
  const side = (stream?.side_data_list || []).find(
    (item) => item.rotation !== undefined,
  );
  const value = Number(side?.rotation ?? stream?.tags?.rotate ?? 0);
  return Number.isFinite(value) ? ((value % 360) + 360) % 360 : 0;
};

// Is the audio already what Meta wants, so it can be copied untouched?
export const audioCopyable = (audio, videoDurationSec) => {
  if (!audio) return false;
  const bitRate = Number(audio.bit_rate) || null;
  const audioDuration = Number(audio.duration);
  return (
    audio.codec_name === "aac" &&
    (!audio.profile || audio.profile === "LC") &&
    Number(audio.sample_rate) === AUDIO_SAMPLE_RATE &&
    audio.channels >= 1 &&
    audio.channels <= 2 &&
    Boolean(bitRate) &&
    bitRate <= AUDIO_BITRATE_KBPS * 1000 * 1.1 &&
    Number.isFinite(audioDuration) &&
    Math.abs(audioDuration - videoDurationSec) <= 0.1
  );
};

// Checks ffprobe's answer for the file as the client sent it. Returns the
// problems (empty = usable), a summary and the plan for the encode.
export const checkSourceProbe = (
  probe,
  { bytes, maxBytes = MAX_VIDEO_BYTES, maxSeconds = DEFAULT_MAX_SECONDS },
) => {
  const streams = probe?.streams || [];
  const format = probe?.format || {};
  const video = streams.find(
    (s) =>
      s.codec_type === "video" &&
      !(s.disposition && s.disposition.attached_pic),
  );
  const audio = streams.find((s) => s.codec_type === "audio");
  const problems = [];
  const formatName = String(format.format_name || "");
  const brand = String(format.tags?.major_brand || "").trim();
  if (!formatName.includes("mp4") || brand === "qt")
    problems.push("The file is not an MP4 video");
  if (!video) problems.push("The file has no video stream");
  const width = Number(video?.width) || 0;
  const height = Number(video?.height) || 0;
  const fps = video ? rate(video.avg_frame_rate || video.r_frame_rate) : 0;
  const videoDuration = Number(video?.duration);
  const durationSec = round2(
    Number.isFinite(videoDuration) && videoDuration > 0
      ? videoDuration
      : Number(format.duration) || 0,
  );
  if (video) {
    if (video.codec_name !== "h264")
      problems.push(
        `The video is ${video.codec_name || "an unknown codec"}, not H.264`,
      );
    if (rotationOf(video))
      problems.push(
        "The video carries a rotation flag; export it upright (1080x1920) without rotation",
      );
    const ratio = width && height ? width / height : 0;
    if (!ratio || Math.abs(ratio - 9 / 16) > 0.01)
      problems.push(
        `The video is ${width}x${height}; a Reel must be vertical 9:16 (1080x1920)`,
      );
    else if (width < SOURCE_MIN.width || height < SOURCE_MIN.height)
      problems.push(
        `The video is ${width}x${height}; at least ${SOURCE_MIN.width}x${SOURCE_MIN.height} is needed (1080x1920 recommended)`,
      );
    else if (width > SOURCE_MAX.width || height > SOURCE_MAX.height)
      problems.push(
        `The video is ${width}x${height}; at most ${SOURCE_MAX.width}x${SOURCE_MAX.height}`,
      );
    if (!(fps >= SOURCE_FPS.min && fps <= SOURCE_FPS.max + 0.5))
      problems.push(
        `The frame rate is ${round2(fps)} fps (${SOURCE_FPS.min}-${SOURCE_FPS.max} allowed)`,
      );
    if (video.pix_fmt && !/^yuv(j)?4[02][02]p/.test(video.pix_fmt))
      problems.push(`Unsupported pixel format ${video.pix_fmt}`);
  }
  if (!(durationSec >= META_MIN_DURATION))
    problems.push(
      `The video is ${durationSec} s long; a Reel needs at least ${META_MIN_DURATION} s`,
    );
  if (durationSec > maxSeconds)
    problems.push(
      `The video is ${durationSec} s long; at most ${maxSeconds} s is accepted`,
    );
  if (!bytes || bytes > maxBytes)
    problems.push(
      `The file is ${bytes || 0} bytes; at most ${maxBytes} bytes is accepted`,
    );
  const hasAudio = Boolean(audio);
  return {
    problems,
    summary: {
      container: formatName || null,
      brand: brand || null,
      durationSec,
      width: width || null,
      height: height || null,
      fps: round2(fps) || null,
      videoCodec: video?.codec_name || null,
      videoProfile: video?.profile || null,
      pixelFormat: video?.pix_fmt || null,
      videoBitRate: Number(video?.bit_rate) || null,
      hasAudio,
      audioCodec: audio?.codec_name || null,
      audioProfile: audio?.profile || null,
      audioSampleRate: audio ? Number(audio.sample_rate) || null : null,
      audioChannels: audio?.channels ?? null,
      audioBitRate: Number(audio?.bit_rate) || null,
      bytes,
    },
    plan: {
      durationSec,
      hasAudio,
      copyAudio: audioCopyable(audio, durationSec),
    },
  };
};

// The logo block: the real logo file (its own colours and proportions, never
// recoloured) above "aquakart.co.in", on a translucent navy plate so it reads
// on any footage, at the top left of the Reels safe area. One transparent
// PNG the size of the frame, laid over every frame.
export const composeBrandOverlay = async ({
  logo,
  widthPercent = 16,
  profile: profileId = DEFAULT_PROFILE,
  font = FONTS.eyebrow,
}) => {
  if (!Buffer.isBuffer(logo) || !logo.length)
    throw new BlogToolError(
      "BRANDING_UNAVAILABLE",
      "The Aquakart logo file could not be loaded",
      undefined,
    );
  const profile = profileOf(profileId);
  const scale = profile.width / 1080;
  const logoWidth = Math.round(
    profile.width * Math.min(30, Math.max(10, widthPercent)) * 0.01,
  );
  let logoLayer;
  try {
    logoLayer = await sharp(logo)
      .resize({ width: logoWidth, fit: "inside", withoutEnlargement: false })
      .png()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new BlogToolError(
      "BRANDING_UNAVAILABLE",
      "The Aquakart logo file could not be read",
    );
  }
  const textSize = Math.round(34 * scale);
  const text = await sharp({
    text: {
      text: `<span foreground="#FFFFFF">${DOMAIN}</span>`,
      font: `${font.family} ${textSize}`,
      fontfile: font.file,
      rgba: true,
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
  const pad = Math.round(22 * scale);
  const gap = Math.round(14 * scale);
  const plateWidth = Math.max(logoLayer.info.width, text.info.width) + pad * 2;
  const plateHeight = logoLayer.info.height + gap + text.info.height + pad * 2;
  const x = Math.round(SAFE_AREA.left * scale);
  const y = Math.round(SAFE_AREA.top * scale);
  const radius = Math.round(18 * scale);
  const plate = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${plateWidth}" height="${plateHeight}"><rect width="${plateWidth}" height="${plateHeight}" rx="${radius}" ry="${radius}" fill="${BRAND_PLATE}"/></svg>`,
  );
  const placement = {
    plate: { x, y, width: plateWidth, height: plateHeight },
    logo: {
      x: x + Math.round((plateWidth - logoLayer.info.width) / 2),
      y: y + pad,
      width: logoLayer.info.width,
      height: logoLayer.info.height,
    },
    domain: {
      x: x + Math.round((plateWidth - text.info.width) / 2),
      y: y + pad + logoLayer.info.height + gap,
      width: text.info.width,
      height: text.info.height,
    },
    frame: { width: profile.width, height: profile.height },
  };
  const safeRight = profile.width - Math.round(SAFE_AREA.right * scale);
  const safeBottom = profile.height - Math.round(SAFE_AREA.bottom * scale);
  if (x + plateWidth > safeRight || y + plateHeight > safeBottom)
    throw new BlogToolError(
      "BRANDING_UNAVAILABLE",
      "The logo block does not fit inside the Reels safe area",
    );
  const overlay = await sharp({
    create: {
      width: profile.width,
      height: profile.height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      { input: plate, left: x, top: y },
      {
        input: logoLayer.data,
        left: placement.logo.x,
        top: placement.logo.y,
      },
      {
        input: text.data,
        left: placement.domain.x,
        top: placement.domain.y,
      },
    ])
    .png()
    .toBuffer();
  return { overlay, placement };
};

// FFmpeg: the client's video scaled to the profile's frame, the brand
// overlay on every frame (none when overlayPath is null: the "plain"
// version of a pre-branded video), the Reels encoder settings. Metadata
// from the source (software, location, ...) is dropped.
export const buildBrandArgs = ({
  input,
  overlayPath,
  output,
  durationSec,
  hasAudio,
  copyAudio,
  profile: profileId = DEFAULT_PROFILE,
  comment,
}) => {
  const profile = profileOf(profileId);
  const { width: W, height: H, fps } = profile;
  const scaled =
    `[0:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,` +
    `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p`;
  const graph = overlayPath
    ? [
        `${scaled}[base]`,
        `[1:v]format=rgba[brand]`,
        `[base][brand]overlay=0:0:format=auto:eof_action=repeat,format=yuv420p[v]`,
      ]
    : [`${scaled}[v]`];
  if (hasAudio && !copyAudio)
    graph.push(`[0:a:0]aresample=${AUDIO_SAMPLE_RATE},apad[a]`);
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-y",
    "-i",
    input,
    ...(overlayPath ? ["-loop", "1", "-i", overlayPath] : []),
    "-filter_complex",
    graph.join(";"),
    "-map_metadata",
    "-1",
    "-map_chapters",
    "-1",
    ...outputArgs({
      profile,
      withAudio: hasAudio,
      d: durationSec.toFixed(3),
      comment,
      audioMap: copyAudio ? "0:a:0" : "[a]",
      copyAudio,
    }),
    output,
  ];
};

// One frame of the branded video for the post's cover picture.
export const buildPosterArgs = (input, output, atSec) => [
  "-hide_banner",
  "-nostdin",
  "-loglevel",
  "error",
  "-y",
  "-ss",
  String(atSec),
  "-i",
  input,
  "-frames:v",
  "1",
  "-q:v",
  "2",
  output,
];

export const createExternalReelProcessor = ({
  run = runProcess,
  probe = (file) => probeFile(file, run),
  keyframes = (file) => probeKeyframes(file, run),
  volume = (file) => measureVolume(file, run),
  tmpRoot = tmpdir(),
  timeoutMs = 10 * 60 * 1000,
  compose = composeBrandOverlay,
} = {}) => ({
  // Checks the file as sent; never changes it.
  async inspectSource(file, { maxBytes, maxSeconds } = {}) {
    const { size } = await stat(file);
    let probed;
    try {
      probed = await probe(file);
    } catch (error) {
      // ffprobe's reason without server paths or addresses.
      const reason = String(error?.message || "ffprobe failed")
        .split(file)
        .join("<file>")
        .replace(/\[[^\]]*@ 0x?[0-9a-f]+\]\s*/gi, "")
        .replace(/[A-Za-z]:[\\/][^\s]*|\/[^\s]*\/[^\s]*/g, "<path>")
        .slice(0, 160);
      return {
        problems: [`The file couldn't be read as a video (${reason})`],
        summary: { bytes: size },
        plan: null,
      };
    }
    return checkSourceProbe(probed, { bytes: size, maxBytes, maxSeconds });
  },

  // The file as uploaded, when it already passes the same checks as a
  // rendered Reel: then it is published unchanged (no re-encode), which
  // keeps a pre-branded video exactly as the client made it.
  // Returns { ok, problems, buffer, sha256, summary, poster, posterSha256 }.
  async asIs(file, { plan, maxBytes }) {
    const dir = await mkdtemp(path.join(tmpRoot, "aquakart-reel-asis-"));
    try {
      const { size } = await stat(file);
      const buffer = await readFile(file);
      const probed = await probe(file);
      const checked = checkReelProbe(probed, {
        durationSec: plan.durationSec,
        bytes: size,
        buffer,
        profile: DEFAULT_PROFILE,
        expectAudio: plan.hasAudio,
        keyframes: await keyframes(file),
      });
      if (size > (maxBytes || MAX_VIDEO_BYTES))
        checked.problems.push("The video is too large");
      if (checked.problems.length)
        return { ok: false, problems: checked.problems };
      if (plan.hasAudio) {
        const loudness = await volume(file).catch(() => ({}));
        checked.summary.audioMaxDb = Number.isFinite(loudness.maxDb)
          ? loudness.maxDb
          : null;
        checked.summary.audioMeanDb = Number.isFinite(loudness.meanDb)
          ? loudness.meanDb
          : null;
      }
      const posterPath = path.join(dir, "cover.jpg");
      const at = Math.min(1, Math.max(0, plan.durationSec / 3));
      await run(FFMPEG, buildPosterArgs(file, posterPath, at.toFixed(2)), {
        timeoutMs: 60000,
      });
      const poster = await readFile(posterPath);
      return {
        ok: true,
        problems: [],
        buffer,
        sha256: sha256(buffer),
        summary: checked.summary,
        poster,
        posterSha256: sha256(poster),
        audio: plan.hasAudio ? "copy" : "none",
      };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },

  // Encodes the checked file for Reels. logo: Buffer of the official logo,
  // burned in with aquakart.co.in; logo null makes the plain version (no
  // overlay). Returns { buffer, summary, poster, audio, placement } or
  // throws RENDER_INVALID with the problems.
  async brand(file, { plan, logo, widthPercent, comment, maxBytes }) {
    const dir = await mkdtemp(path.join(tmpRoot, "aquakart-reel-import-"));
    try {
      let overlayPath = null;
      let placement = null;
      if (logo) {
        const composed = await compose({ logo, widthPercent });
        placement = composed.placement;
        overlayPath = path.join(dir, "brand.png");
        await writeFile(overlayPath, composed.overlay);
      }
      const output = path.join(dir, "reel.mp4");
      const encode = async (copyAudio) => {
        await run(
          FFMPEG,
          buildBrandArgs({
            input: file,
            overlayPath,
            output,
            durationSec: plan.durationSec,
            hasAudio: plan.hasAudio,
            copyAudio,
            comment,
          }),
          { timeoutMs },
        );
        const { size } = await stat(output);
        const buffer = await readFile(output);
        const probed = await probe(output);
        const checked = checkReelProbe(probed, {
          durationSec: plan.durationSec,
          bytes: size,
          buffer,
          profile: DEFAULT_PROFILE,
          expectAudio: plan.hasAudio,
          keyframes: await keyframes(output),
        });
        if (size > (maxBytes || MAX_VIDEO_BYTES))
          checked.problems.push("The branded video is too large");
        return { buffer, ...checked };
      };
      let audio = plan.hasAudio
        ? plan.copyAudio
          ? "copy"
          : "transcode"
        : "none";
      let result = await encode(plan.copyAudio);
      // A copied track that still fails the checks is encoded instead.
      if (result.problems.length && plan.copyAudio) {
        audio = "transcode";
        result = await encode(false);
      }
      if (plan.hasAudio) {
        const loudness = await volume(output).catch(() => ({}));
        result.summary.audioMaxDb = Number.isFinite(loudness.maxDb)
          ? loudness.maxDb
          : null;
        result.summary.audioMeanDb = Number.isFinite(loudness.meanDb)
          ? loudness.meanDb
          : null;
      }
      if (result.problems.length)
        throw new BlogToolError(
          "RENDER_INVALID",
          `The ${logo ? "branded" : "encoded"} video failed its checks: ${result.problems.join("; ")}`,
          { problems: result.problems, summary: result.summary },
        );
      const posterPath = path.join(dir, "cover.jpg");
      const at = Math.min(1, Math.max(0, plan.durationSec / 3));
      await run(FFMPEG, buildPosterArgs(output, posterPath, at.toFixed(2)), {
        timeoutMs: 60000,
      });
      const poster = await readFile(posterPath);
      return {
        buffer: result.buffer,
        sha256: sha256(result.buffer),
        summary: result.summary,
        poster,
        posterSha256: sha256(poster),
        audio,
        placement,
      };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },
});
