import { spawn } from "node:child_process";
import { BlogToolError } from "../../services/mcp/errors.js";
import {
  AUDIO_SAMPLE_RATE,
  REEL_FPS,
  REEL_HEIGHT,
  REEL_WIDTH,
  clipPlan,
} from "./settings.js";

// FFmpeg/FFprobe for Reels. The executables come from the Docker image
// (apk add ffmpeg) and are started with child_process.spawn, never a shell:
// every argument is passed as its own array item, so no file name or value
// can be interpreted as a command. Argument builders are pure for tests.

export const FFMPEG = "ffmpeg";
export const FFPROBE = "ffprobe";
// Instagram accepts Reels up to 300 MB; Cloudinary's upload limit is lower.
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const ZOOM = 0.08; // slow zoom: 8% over the whole video

const fixed = (value) => Number(value).toFixed(3);

// Video: the still (already 1080x1920, or 2x for zoom) with the effect and
// the optional fade in from / out to black.
const videoChain = (config) => {
  const d = config.durationSec;
  const frames = Math.round(d * REEL_FPS);
  const parts = [];
  if (config.effect === "zoom_in" || config.effect === "zoom_out") {
    const z =
      config.effect === "zoom_in"
        ? `1+${ZOOM}*on/${frames - 1}`
        : `${1 + ZOOM}-${ZOOM}*on/${frames - 1}`;
    parts.push(
      `zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${REEL_WIDTH}x${REEL_HEIGHT}:fps=${REEL_FPS}`,
    );
  } else {
    parts.push(`scale=${REEL_WIDTH}:${REEL_HEIGHT}`, `fps=${REEL_FPS}`);
  }
  parts.push("setsar=1");
  if (config.fadeVideo) {
    const out = Math.min(0.6, d / 4);
    parts.push(
      `fade=t=in:st=0:d=0.4`,
      `fade=t=out:st=${fixed(d - out)}:d=${fixed(out)}`,
    );
  }
  parts.push("format=yuv420p");
  return `[0:v]${parts.join(",")}[v]`;
};

// Audio: the selected part (trim), looped if asked, volume, fades, padded
// with silence to the video's length, 48 kHz stereo.
const audioChain = (config) => {
  const d = config.durationSec;
  const plan = clipPlan(config);
  const format = `aresample=${AUDIO_SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo`;
  if (!plan) return `[1:a]${format},atrim=end=${fixed(d)}[a]`;
  const { audio } = config;
  const parts = [
    `atrim=start=${fixed(audio.startSec)}:end=${fixed(audio.endSec)}`,
    "asetpts=PTS-STARTPTS",
    format,
  ];
  if (audio.loop) {
    const samples = Math.max(1, Math.round(plan.segment * AUDIO_SAMPLE_RATE));
    parts.push(`aloop=loop=-1:size=${samples}`, "asetpts=N/SR/TB");
  }
  parts.push(`atrim=end=${fixed(plan.audible)}`, `volume=${audio.volume}`);
  if (plan.fadeIn > 0) parts.push(`afade=t=in:st=0:d=${fixed(plan.fadeIn)}`);
  if (plan.fadeOut > 0)
    parts.push(
      `afade=t=out:st=${fixed(plan.audible - plan.fadeOut)}:d=${fixed(plan.fadeOut)}`,
    );
  parts.push("apad", `atrim=end=${fixed(d)}`);
  return `[1:a]${parts.join(",")}[a]`;
};

// Full ffmpeg argument list. `stillPath` is the prepared frame, `audioPath`
// the downloaded audio file or null for a silent track.
export const buildRenderArgs = ({
  config,
  stillPath,
  audioPath,
  outPath,
  comment,
}) => {
  const d = fixed(config.durationSec);
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-y",
    "-loop",
    "1",
    "-framerate",
    String(REEL_FPS),
    "-t",
    d,
    "-i",
    stillPath,
    ...(audioPath
      ? ["-i", audioPath]
      : [
          "-f",
          "lavfi",
          "-t",
          d,
          "-i",
          `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
        ]),
    "-filter_complex",
    `${videoChain(config)};${audioChain(config)}`,
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-profile:v",
    "high",
    "-level:v",
    "4.1",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(REEL_FPS),
    "-g",
    String(REEL_FPS * 2),
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-ar",
    String(AUDIO_SAMPLE_RATE),
    "-ac",
    "2",
    "-t",
    d,
    "-threads",
    "2",
    "-movflags",
    "+faststart",
    ...(comment ? ["-metadata", `comment=${comment}`] : []),
    outPath,
  ];
};

export const buildProbeArgs = (path) => [
  "-v",
  "error",
  "-print_format",
  "json",
  "-show_format",
  "-show_streams",
  path,
];

// Runs an executable without a shell. Output is capped; the process is
// killed after `timeoutMs`.
export const runProcess = (
  command,
  args,
  { timeoutMs = 300000, maxOutput = 2 * 1024 * 1024, spawnImpl = spawn } = {},
) =>
  new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < maxOutput) stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 20000) stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(
        error?.code === "ENOENT"
          ? new BlogToolError(
              "FFMPEG_MISSING",
              `${command} is not installed on the server`,
            )
          : error,
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut)
        reject(new BlogToolError("RENDER_TIMEOUT", `${command} took too long`));
      else if (code !== 0)
        reject(
          new BlogToolError(
            command === FFPROBE ? "PROBE_FAILED" : "RENDER_FAILED",
            `${command} failed (exit ${code}): ${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}`,
          ),
        );
      else resolve({ stdout, stderr });
    });
  });

export const probeFile = async (path, run = runProcess) => {
  const { stdout } = await run(FFPROBE, buildProbeArgs(path), {
    timeoutMs: 60000,
  });
  try {
    return JSON.parse(stdout);
  } catch (_error) {
    throw new BlogToolError(
      "PROBE_FAILED",
      "ffprobe returned unreadable output",
    );
  }
};

const rate = (value) => {
  const [a, b] = String(value || "0/1")
    .split("/")
    .map(Number);
  return b ? a / b : a;
};

// Top-level MP4 boxes: fast start means "moov" comes before "mdat".
export const moovBeforeMdat = (buffer) => {
  let offset = 0;
  let moov = -1;
  let mdat = -1;
  while (offset + 8 <= buffer.length) {
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    if (size === 1 && offset + 16 <= buffer.length)
      size = Number(buffer.readBigUInt64BE(offset + 8));
    if (type === "moov" && moov < 0) moov = offset;
    if (type === "mdat" && mdat < 0) mdat = offset;
    if (size < 8) break;
    offset += size;
  }
  return moov >= 0 && mdat >= 0 && moov < mdat;
};

// Instagram Reel checks on ffprobe's answer. Returns the stream summary and
// a list of problems (empty when the video is good).
export const checkReelProbe = (probe, { durationSec, bytes, buffer }) => {
  const streams = probe?.streams || [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const duration = Number(probe?.format?.duration) || 0;
  const problems = [];
  if (!String(probe?.format?.format_name || "").includes("mp4"))
    problems.push("Container is not MP4");
  if (!video) problems.push("No video stream");
  else {
    if (video.codec_name !== "h264") problems.push("Video is not H.264");
    if (video.width !== REEL_WIDTH || video.height !== REEL_HEIGHT)
      problems.push(`Video is ${video.width}x${video.height}, not 1080x1920`);
    if (video.pix_fmt !== "yuv420p")
      problems.push("Pixel format is not yuv420p");
    if (
      Math.abs(rate(video.avg_frame_rate || video.r_frame_rate) - REEL_FPS) >
      0.5
    )
      problems.push("Frame rate is not 30 fps");
  }
  if (!audio) problems.push("No audio stream");
  else {
    if (audio.codec_name !== "aac") problems.push("Audio is not AAC");
    if (Number(audio.sample_rate) !== AUDIO_SAMPLE_RATE)
      problems.push("Audio is not 48 kHz");
  }
  if (Math.abs(duration - durationSec) > 0.35)
    problems.push(
      `Video is ${duration.toFixed(2)} s long, expected ${durationSec} s`,
    );
  if (!bytes || bytes > MAX_VIDEO_BYTES)
    problems.push("Video file is too large");
  if (buffer && !moovBeforeMdat(buffer))
    problems.push("Video is not fast-start (moov after mdat)");
  return {
    problems,
    summary: {
      durationSec: Math.round(duration * 100) / 100,
      width: video?.width ?? null,
      height: video?.height ?? null,
      fps: video
        ? Math.round(rate(video.avg_frame_rate || video.r_frame_rate) * 100) /
          100
        : null,
      videoCodec: video?.codec_name || null,
      audioCodec: audio?.codec_name || null,
      audioSampleRate: audio ? Number(audio.sample_rate) : null,
      bytes,
    },
  };
};

// Audio Library uploads: what ffprobe says about an uploaded file.
export const AUDIO_FORMATS = ["mp3", "wav", "aac", "m4a"];
export const checkAudioProbe = (probe) => {
  const streams = probe?.streams || [];
  const audio = streams.find((s) => s.codec_type === "audio");
  const video = streams.find(
    (s) =>
      s.codec_type === "video" &&
      !(s.disposition && s.disposition.attached_pic),
  );
  const duration = Number(probe?.format?.duration || audio?.duration) || 0;
  const problems = [];
  if (!audio) problems.push("The file has no audio");
  if (video) problems.push("The file contains video; upload audio only");
  if (duration < 1) problems.push("The audio is shorter than 1 second");
  if (duration > 15 * 60) problems.push("The audio is longer than 15 minutes");
  const formatName = String(probe?.format?.format_name || "");
  const codec = audio?.codec_name || "";
  let format = null;
  if (codec === "mp3" || formatName.includes("mp3")) format = "mp3";
  else if (formatName.includes("wav")) format = "wav";
  else if (formatName === "aac" || formatName.includes("adts")) format = "aac";
  else if (formatName.includes("mp4") || formatName.includes("m4a"))
    format = codec === "aac" || codec === "alac" ? "m4a" : null;
  if (!format) problems.push("Upload an MP3, WAV, AAC or M4A file");
  return {
    problems,
    summary: {
      format,
      codec: codec || null,
      durationSec: Math.round(duration * 100) / 100,
      sampleRate: audio ? Number(audio.sample_rate) || null : null,
      channels: audio?.channels ?? null,
      bitRate: Number(probe?.format?.bit_rate) || null,
      tags: probe?.format?.tags || {},
    },
  };
};

// Loudness check on a rendered video's audio (ffmpeg volumedetect). A Reel
// whose loudest moment is below SILENCE_MAX_DB is treated as silent.
export const SILENCE_MAX_DB = -45;
export const buildVolumeArgs = (path) => [
  "-hide_banner",
  "-nostdin",
  "-nostats",
  "-i",
  path,
  "-map",
  "0:a:0",
  "-af",
  "volumedetect",
  "-f",
  "null",
  "-",
];
export const parseVolume = (stderr) => {
  const read = (name) => {
    const match = new RegExp(`${name}:\\s*(-?inf|-?[\\d.]+)\\s*dB`).exec(
      String(stderr || ""),
    );
    if (!match) return null;
    return /inf/.test(match[1]) ? -Infinity : Number(match[1]);
  };
  return { meanDb: read("mean_volume"), maxDb: read("max_volume") };
};
export const measureVolume = async (path, run = runProcess) => {
  const { stderr } = await run(FFMPEG, buildVolumeArgs(path), {
    timeoutMs: 120000,
  });
  return parseVolume(stderr);
};

// A browser-friendly MP3 copy of an uploaded track (for codecs such as ALAC
// that some browsers can't play).
export const buildPreviewArgs = (input, output) => [
  "-hide_banner",
  "-nostdin",
  "-loglevel",
  "error",
  "-y",
  "-i",
  input,
  "-vn",
  "-ac",
  "2",
  "-ar",
  "44100",
  "-c:a",
  "libmp3lame",
  "-b:a",
  "160k",
  output,
];
