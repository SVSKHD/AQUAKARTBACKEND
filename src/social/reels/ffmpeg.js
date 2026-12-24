import { spawn } from "node:child_process";
import { BlogToolError } from "../../services/mcp/errors.js";
import {
  AUDIO_BITRATE_KBPS,
  AUDIO_SAMPLE_RATE,
  META_MAX_BYTES,
  META_MAX_DURATION,
  META_MIN_DURATION,
  clipPlan,
  profileOf,
} from "./settings.js";

// FFmpeg/FFprobe for Reels. The executables come from the Docker image
// (apk add ffmpeg) and are started with child_process.spawn, never a shell:
// every argument is passed as its own array item, so no file name or value
// can be interpreted as a command. Argument builders are pure for tests.

export const FFMPEG = "ffmpeg";
export const FFPROBE = "ffprobe";
// Instagram accepts Reels up to 300 MB; Cloudinary's upload limit is lower.
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
// Keyframe every 2 s (Meta: 2-5 s); the check allows up to 5 s.
export const GOP_SECONDS = 2;
export const MAX_KEYFRAME_GAP_SEC = 5;
const ZOOM = 0.08; // slow zoom: 8% over the whole video

const fixed = (value) => Number(value).toFixed(3);

// The part of the frame a zoom may move (editorial artwork: the picture
// above the headline and logo), as whole even pixels of the profile's
// frame, or null for the whole frame. `area` is { top, height } as
// fractions of the frame height.
export const motionRegion = (area, profile) => {
  const top = Number(area?.top);
  const height = Number(area?.height);
  if (
    !Number.isFinite(top) ||
    !Number.isFinite(height) ||
    top < 0 ||
    height < 0.2 ||
    top + height > 1
  )
    return null;
  const even = (v) => Math.round(v / 2) * 2;
  const y = even(top * profile.height);
  return {
    y,
    height: Math.min(even(height * profile.height), profile.height - y),
  };
};

// Video: the still (already the profile's size, or 2x for zoom) with the
// effect and the optional fade in from / out to black. With a motion area
// only that part zooms; the rest (headline, logo) stays still.
const videoChain = (config, profile, motionArea = null) => {
  const d = config.durationSec;
  const { width, height, fps } = profile;
  const frames = Math.round(d * fps);
  const parts = [];
  const zooming = config.effect === "zoom_in" || config.effect === "zoom_out";
  const region = zooming ? motionRegion(motionArea, profile) : null;
  let head = "[0:v]";
  let prefix = "";
  if (zooming) {
    const z =
      config.effect === "zoom_in"
        ? `1+${ZOOM}*on/${frames - 1}`
        : `${1 + ZOOM}-${ZOOM}*on/${frames - 1}`;
    if (region) {
      prefix =
        `[0:v]split=2[still][area];` +
        `[still]scale=${width}:${height},fps=${fps}[base];` +
        `[area]crop=w=${width * 2}:h=${region.height * 2}:x=0:y=${region.y * 2},` +
        `zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${region.height}:fps=${fps}[moving];`;
      head = "[base][moving]";
      parts.push(`overlay=0:${region.y}:shortest=1`);
    } else
      parts.push(
        `zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${height}:fps=${fps}`,
      );
  } else {
    parts.push(`scale=${width}:${height}`, `fps=${fps}`);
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
  return `${prefix}${head}${parts.join(",")}[v]`;
};

// Audio: the selected part (trim), looped if asked, volume, fades, padded
// with silence to the video's length, 48 kHz stereo.
const audioChain = (config, input = 1) => {
  const d = config.durationSec;
  const plan = clipPlan(config);
  const format = `aresample=${AUDIO_SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo`;
  if (!plan) return `[${input}:a]${format},atrim=end=${fixed(d)}[a]`;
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
  return `[${input}:a]${parts.join(",")}[a]`;
};

// Does the rendered Reel carry an audio stream? A track always; without
// one, a silent AAC track unless the Reel is video-only.
export const expectsAudio = (config) =>
  Boolean(config?.audio) || config?.silentTrack !== "none";

// Encoder settings shared by single-picture and slide Reels (Meta's spec:
// H.264 closed GOP, 4:2:0, BT.709, AAC-LC 48 kHz stereo, fast start).
// audioMap: the audio to take (a filter label, or an input stream such as
// "0:a:0" for an imported video); copyAudio keeps it as it is (already
// AAC-LC 48 kHz, 1-2 channels, ≤128 kb/s) instead of encoding it again.
export const outputArgs = ({
  profile,
  withAudio,
  d,
  comment,
  audioMap = "[a]",
  copyAudio = false,
}) => {
  const gop = String(profile.fps * GOP_SECONDS);
  return [
    "-map",
    "[v]",
    ...(withAudio ? ["-map", audioMap] : []),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    String(profile.crf),
    "-maxrate",
    `${profile.maxrateKbps}k`,
    "-bufsize",
    `${profile.bufsizeKbps}k`,
    "-profile:v",
    profile.profile,
    "-level:v",
    profile.level,
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(profile.fps),
    "-g",
    gop,
    "-keyint_min",
    gop,
    "-sc_threshold",
    "0",
    "-flags",
    "+cgop",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
    ...(withAudio && copyAudio
      ? ["-c:a", "copy"]
      : withAudio
        ? [
            "-c:a",
            "aac",
            "-profile:a",
            "aac_low",
            "-b:a",
            `${AUDIO_BITRATE_KBPS}k`,
            "-ar",
            String(AUDIO_SAMPLE_RATE),
            "-ac",
            "2",
          ]
        : ["-an"]),
    "-t",
    d,
    "-threads",
    "2",
    "-movflags",
    "+faststart",
    "-use_editlist",
    "0",
    ...(comment ? ["-metadata", `comment=${comment}`] : []),
  ];
};

// Full ffmpeg argument list. `stillPath` is the prepared frame, `audioPath`
// the downloaded audio file or null (silent AAC track or video-only).
export const buildRenderArgs = ({
  config,
  profile: profileId,
  stillPath,
  audioPath,
  outPath,
  comment,
  motionArea = null,
}) => {
  const profile = profileOf(profileId);
  const d = fixed(config.durationSec);
  const withAudio = Boolean(audioPath) || expectsAudio(config);
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-y",
    "-loop",
    "1",
    "-framerate",
    String(profile.fps),
    "-t",
    d,
    "-i",
    stillPath,
    ...(audioPath
      ? ["-i", audioPath]
      : withAudio
        ? [
            "-f",
            "lavfi",
            "-t",
            d,
            "-i",
            `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
          ]
        : []),
    "-filter_complex",
    withAudio
      ? `${videoChain(config, profile, motionArea)};${audioChain(audioPath ? config : { ...config, audio: null })}`
      : videoChain(config, profile, motionArea),
    ...outputArgs({ profile, withAudio, d, comment }),
    outPath,
  ];
};

// ---- Slide Reels (multi-slide educational Reels) ---------------------
//
// Inputs, in order: per slide its plate (photo + fade on navy; 2x size
// when it moves) and its text layer (transparent), then the logo, then the
// audio (a track, a silent AAC source, or none). Per slide the plate zooms
// or drifts (parallax against the still text), the text fades in and rises
// a few pixels, then the slides are joined with xfade (or cut) and the
// real logo is overlaid last, so it never moves or fades with a slide.

const SLIDE_ZOOM = 0.06; // 6% over a slide
const PARALLAX_ZOOM = 1.08;
const TEXT_RISE_PX = 22;
const TEXT_FADE_SEC = 0.7;

// The xfade name of each transition (null: plain cut).
export const SLIDE_XFADE = Object.freeze({
  crossfade: "fade",
  fade_navy: "fadeblack",
  slide: "smoothleft",
  mask_reveal: "circleopen",
  wipe_up: "smoothup",
  cut: null,
});

// When each slide starts in the Reel, and the Reel's length.
export const slideTimeline = (slides, transition) => {
  const t = SLIDE_XFADE[transition?.type] ? transition.durationSec || 0 : 0;
  const starts = [];
  let at = 0;
  for (const slide of slides) {
    starts.push(Math.round(at * 1000) / 1000);
    at += slide.durationSec - t;
  }
  return {
    starts,
    overlap: t,
    total: Math.round((at + t) * 1000) / 1000,
  };
};

const plateChain = (index, slide, profile) => {
  const { width, height, fps } = profile;
  const frames = Math.max(2, Math.round(slide.durationSec * fps));
  const last = frames - 1;
  const xc = "(iw-iw/zoom)/2";
  if (slide.motion === "zoom_in" || slide.motion === "zoom_out") {
    const z =
      slide.motion === "zoom_in"
        ? `1+${SLIDE_ZOOM}*on/${last}`
        : `${1 + SLIDE_ZOOM}-${SLIDE_ZOOM}*on/${last}`;
    // Anchored on the upper third, where the product is.
    return `[${index}:v]zoompan=z='${z}':x='${xc}':y='(ih-ih/zoom)*0.35':d=1:s=${width}x${height}:fps=${fps}`;
  }
  if (slide.motion === "parallax")
    // Slow upward drift at a fixed small zoom: the photo moves, the text
    // in front of it does not.
    return `[${index}:v]zoompan=z='${PARALLAX_ZOOM}':x='${xc}':y='(ih-ih/zoom)*(0.65-0.45*on/${last})':d=1:s=${width}x${height}:fps=${fps}`;
  return `[${index}:v]scale=${width}:${height},fps=${fps}`;
};

export const buildSlideshowArgs = ({
  slides, // [{ platePath, textPath, durationSec, motion }]
  logo, // { path, x, y } in profile pixels
  transition,
  config, // reel config: silentTrack, fadeVideo, audio clip
  profile: profileId,
  audioPath,
  outPath,
  comment,
}) => {
  const profile = profileOf(profileId);
  const { fps } = profile;
  const { starts, overlap, total } = slideTimeline(slides, transition);
  const d = fixed(total);
  const audioConfig = { ...config, durationSec: total };
  const withAudio = Boolean(audioPath) || expectsAudio(config);
  const inputs = [];
  for (const slide of slides) {
    const len = fixed(slide.durationSec);
    inputs.push("-loop", "1", "-framerate", String(fps), "-t", len);
    inputs.push("-i", slide.platePath);
    inputs.push("-loop", "1", "-framerate", String(fps), "-t", len);
    inputs.push("-i", slide.textPath);
  }
  const logoIndex = slides.length * 2;
  inputs.push("-loop", "1", "-framerate", String(fps), "-t", d);
  inputs.push("-i", logo.path);
  const audioIndex = logoIndex + 1;
  if (audioPath) inputs.push("-i", audioPath);
  else if (withAudio)
    inputs.push(
      "-f",
      "lavfi",
      "-t",
      d,
      "-i",
      `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
    );

  const graph = [];
  slides.forEach((slide, i) => {
    // Text starts once the slide is fully in view.
    const delay = i === 0 ? 0.35 : overlap + 0.2;
    graph.push(
      `${plateChain(i * 2, slide, profile)},setsar=1,format=yuv420p[p${i}]`,
      `[${i * 2 + 1}:v]format=rgba,fade=t=in:st=${fixed(delay)}:d=${fixed(TEXT_FADE_SEC)}:alpha=1[t${i}]`,
      `[p${i}][t${i}]overlay=x=0:y='min(${TEXT_RISE_PX},max(0,${TEXT_RISE_PX}*(1-(t-${fixed(delay)})/${fixed(TEXT_FADE_SEC)})))':eval=frame:shortest=1,fps=${fps},settb=1/${fps},format=yuv420p[s${i}]`,
    );
  });
  const xfade = SLIDE_XFADE[transition?.type];
  let joined = "[s0]";
  if (slides.length > 1) {
    if (xfade) {
      for (let i = 1; i < slides.length; i += 1) {
        const out = `[x${i}]`;
        graph.push(
          `${joined}[s${i}]xfade=transition=${xfade}:duration=${fixed(overlap)}:offset=${fixed(starts[i])}${out}`,
        );
        joined = out;
      }
    } else {
      graph.push(
        `${slides.map((_, i) => `[s${i}]`).join("")}concat=n=${slides.length}:v=1:a=0[x]`,
      );
      joined = "[x]";
    }
  }
  const tail = [`overlay=x=${logo.x}:y=${logo.y}:shortest=1`, "setsar=1"];
  if (config.fadeVideo) {
    const out = Math.min(0.6, total / 4);
    tail.push(
      "fade=t=in:st=0:d=0.4",
      `fade=t=out:st=${fixed(total - out)}:d=${fixed(out)}`,
    );
  }
  tail.push("format=yuv420p");
  graph.push(`${joined}[${logoIndex}:v]${tail.join(",")}[v]`);
  if (withAudio)
    graph.push(
      audioChain(
        audioPath ? audioConfig : { ...audioConfig, audio: null },
        audioIndex,
      ),
    );
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-y",
    ...inputs,
    "-filter_complex",
    graph.join(";"),
    ...outputArgs({ profile, withAudio, d, comment }),
    outPath,
  ];
};

// ---- Cinematic slide Reels (composition v4) ---------------------------
//
// Layers per slide, bottom to top:
//   back       the blurred photo (2x), drifting slowly the other way
//              (layered parallax)
//   card       the photo inside the rounded card (alphamerge with the
//              card mask), eased cinematic zoom or drift with a short
//              settle at the start of every slide
//   deco       local scrim, hairline, the detail inset (still)
//   watermark  the logo at 10 % (still, identical on every slide)
//   text parts lead, takeaways and the info row, staggered: each fades in
//              and rises a few pixels with an ease-out curve
// Slides are joined with xfade (mask transitions keep identical pixels, so
// the watermark never moves), and the brand layer (aquakart.co.in and the
// real logo) is overlaid last on the whole Reel: it never moves or fades.

export const CINEMATIC_XFADE = Object.freeze({
  crossfade: "fade",
  fade_navy: "fadeblack",
  slide: "smoothleft",
  mask_reveal: "circleopen",
  wipe_up: "smoothup",
  cut: null,
});
const CARD_SETTLE = 0.05; // the card photo settles from 5 % larger
const SETTLE_SEC = 1.1;
const PART_RISE_PX = 18;
const PART_FADE_SEC = 0.6;
const PART_STAGGER_SEC = 0.28;

// Eased progress 0-1 over the slide (sine in-out), for zoompan (`on`).
const eased = (last) => `(0.5-0.5*cos(PI*on/${last}))`;

const cardZoom = (motion, last, fps) => {
  const e = eased(last);
  const settle = `(1+${CARD_SETTLE}*pow(max(0,1-on/${Math.round(SETTLE_SEC * fps)}),3))`;
  const base =
    motion === "zoom_in"
      ? `(1+0.08*${e})`
      : motion === "zoom_out"
        ? `(1.1-0.08*${e})`
        : motion === "parallax"
          ? "1.1"
          : `(1+0.03*${e})`;
  return `${base}*${settle}`;
};

export const buildCinematicSlideshowArgs = ({
  slides, // [{ backPath, cardPath, maskPath, decoPath, watermarkPath, parts: [path], card: {x,y,width,height}, durationSec, motion }]
  brandPath,
  transition,
  config,
  profile: profileId,
  audioPath,
  outPath,
  comment,
}) => {
  const profile = profileOf(profileId);
  const { fps, width, height } = profile;
  const xfade = CINEMATIC_XFADE[transition?.type] ?? "fade";
  const timeline = slideTimeline(slides, {
    ...transition,
    type: xfade ? "crossfade" : "cut",
  });
  const { starts, overlap, total } = timeline;
  const d = fixed(total);
  const withAudio = Boolean(audioPath) || expectsAudio(config);
  const inputs = [];
  const loop = (file, len) =>
    inputs.push("-loop", "1", "-framerate", String(fps), "-t", len, "-i", file);
  const index = [];
  let n = 0;
  for (const slide of slides) {
    const len = fixed(slide.durationSec);
    const at = { back: n, card: n + 1, mask: n + 2, deco: n + 3, mark: n + 4 };
    loop(slide.backPath, len);
    loop(slide.cardPath, len);
    loop(slide.maskPath, len);
    loop(slide.decoPath, len);
    loop(slide.watermarkPath, len);
    n += 5;
    at.parts = slide.parts.map((file) => {
      loop(file, len);
      n += 1;
      return n - 1;
    });
    index.push(at);
  }
  const brandIndex = n;
  loop(brandPath, d);
  const audioIndex = brandIndex + 1;
  if (audioPath) inputs.push("-i", audioPath);
  else if (withAudio)
    inputs.push(
      "-f",
      "lavfi",
      "-t",
      d,
      "-i",
      `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
    );

  const graph = [];
  slides.forEach((slide, i) => {
    const at = index[i];
    const frames = Math.max(2, Math.round(slide.durationSec * fps));
    const last = frames - 1;
    const e = eased(last);
    const { card } = slide;
    const dir = i % 2 ? -1 : 1;
    // Back: slow zoom and a sideways drift against the card's movement.
    graph.push(
      `[${at.back}:v]zoompan=z='1.06+0.03*${e}':x='(iw-iw/zoom)*(0.5+${0.35 * dir}*(${e}-0.5))':y='(ih-ih/zoom)/2':d=1:s=${width}x${height}:fps=${fps},setsar=1,format=rgba[b${i}]`,
    );
    const y =
      slide.motion === "parallax"
        ? `(ih-ih/zoom)*(0.7-0.4*${e})`
        : "(ih-ih/zoom)*0.4";
    graph.push(
      `[${at.card}:v]zoompan=z='${cardZoom(slide.motion, last, fps)}':x='(iw-iw/zoom)/2':y='${y}':d=1:s=${card.width}x${card.height}:fps=${fps},setsar=1,format=rgba[c${i}]`,
      `[${at.mask}:v]scale=${card.width}:${card.height},format=gray[m${i}]`,
      `[c${i}][m${i}]alphamerge${i === 0 ? ",fade=t=in:st=0:d=0.6:alpha=1" : ""}[cm${i}]`,
      `[b${i}][cm${i}]overlay=x=${card.x}:y=${card.y}:shortest=1[bc${i}]`,
      `[${at.deco}:v]format=rgba${i === 0 ? ",fade=t=in:st=0.15:d=0.6:alpha=1" : ""}[d${i}]`,
      `[bc${i}][d${i}]overlay=0:0:shortest=1[bd${i}]`,
      `[bd${i}][${at.mark}:v]overlay=0:0:shortest=1[w${i}]`,
    );
    // Text parts, staggered once the slide is in view.
    const start = i === 0 ? 0.5 : overlap + 0.15;
    let prev = `[w${i}]`;
    at.parts.forEach((input, k) => {
      const st = start + k * PART_STAGGER_SEC;
      const p = `clip((t-${fixed(st)})/${fixed(PART_FADE_SEC)},0,1)`;
      graph.push(
        `[${input}:v]format=rgba,fade=t=in:st=${fixed(st)}:d=${fixed(PART_FADE_SEC)}:alpha=1[t${i}_${k}]`,
        `${prev}[t${i}_${k}]overlay=x=0:y='${PART_RISE_PX}*pow(1-${p},3)':eval=frame:shortest=1[o${i}_${k}]`,
      );
      prev = `[o${i}_${k}]`;
    });
    graph.push(`${prev}fps=${fps},settb=1/${fps},format=yuv420p[s${i}]`);
  });
  let joined = "[s0]";
  if (slides.length > 1) {
    if (xfade) {
      for (let i = 1; i < slides.length; i += 1) {
        const out = `[x${i}]`;
        graph.push(
          `${joined}[s${i}]xfade=transition=${xfade}:duration=${fixed(overlap)}:offset=${fixed(starts[i])}${out}`,
        );
        joined = out;
      }
    } else {
      graph.push(
        `${slides.map((_, i) => `[s${i}]`).join("")}concat=n=${slides.length}:v=1:a=0[x]`,
      );
      joined = "[x]";
    }
  }
  const tail = ["overlay=0:0:shortest=1", "setsar=1"];
  if (config.fadeVideo) {
    const out = Math.min(0.6, total / 4);
    tail.push(`fade=t=out:st=${fixed(total - out)}:d=${fixed(out)}`);
  }
  tail.push("format=yuv420p");
  graph.push(`${joined}[${brandIndex}:v]${tail.join(",")}[v]`);
  if (withAudio)
    graph.push(
      audioChain(
        audioPath
          ? { ...config, durationSec: total }
          : { ...config, durationSec: total, audio: null },
        audioIndex,
      ),
    );
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-y",
    ...inputs,
    "-filter_complex",
    graph.join(";"),
    ...outputArgs({ profile, withAudio, d, comment }),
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

// Keyframe times of the first video stream (packet flags "K").
export const buildKeyframeArgs = (path) => [
  "-v",
  "error",
  "-select_streams",
  "v:0",
  "-show_entries",
  "packet=pts_time,flags",
  "-print_format",
  "json",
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

// Keyframe times (seconds) from ffprobe's packet list, measured from the
// stream's first frame. With B-frames and no edit list (Meta wants none)
// the first frame's pts is the composition delay (e.g. 2 frames), not 0;
// measuring from it keeps "starts on a keyframe" true for a valid video and
// false when the first frame isn't a keyframe.
export const parseKeyframes = (probe) => {
  const packets = (probe?.packets || [])
    .map((p) => ({
      time: Number(p.pts_time),
      key: String(p.flags || "").includes("K"),
    }))
    .filter((p) => Number.isFinite(p.time));
  if (!packets.length) return [];
  const start = packets.reduce((min, p) => Math.min(min, p.time), Infinity);
  return packets
    .filter((p) => p.key)
    .map((p) => Math.round((p.time - start) * 1e6) / 1e6)
    .sort((x, y) => x - y);
};

export const probeKeyframes = async (path, run = runProcess) => {
  const { stdout } = await run(FFPROBE, buildKeyframeArgs(path), {
    timeoutMs: 60000,
  });
  try {
    return parseKeyframes(JSON.parse(stdout));
  } catch (_error) {
    throw new BlogToolError(
      "PROBE_FAILED",
      "ffprobe returned unreadable keyframe output",
    );
  }
};

const rate = (value) => {
  const [a, b] = String(value || "0/1")
    .split("/")
    .map(Number);
  return b ? a / b : a;
};

// MP4 boxes. Containers we walk into to find nested boxes.
const CONTAINER_BOXES = new Set(["moov", "trak", "edts", "mdia", "minf"]);
const walkBoxes = (buffer, start, end, visit, depth = 0) => {
  let offset = start;
  while (offset + 8 <= end) {
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    let header = 8;
    if (size === 1 && offset + 16 <= end) {
      size = Number(buffer.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) size = end - offset;
    if (size < header) break;
    visit(type, offset, depth);
    if (CONTAINER_BOXES.has(type) && depth < 6)
      walkBoxes(
        buffer,
        offset + header,
        Math.min(offset + size, end),
        visit,
        depth + 1,
      );
    offset += size;
  }
};

// Top-level MP4 boxes: fast start means "moov" comes before "mdat".
export const moovBeforeMdat = (buffer) => {
  let moov = -1;
  let mdat = -1;
  walkBoxes(buffer, 0, buffer.length, (type, offset, depth) => {
    if (depth !== 0) return;
    if (type === "moov" && moov < 0) moov = offset;
    if (type === "mdat" && mdat < 0) mdat = offset;
  });
  return moov >= 0 && mdat >= 0 && moov < mdat;
};

// Edit lists (moov/trak/edts/elst): Meta asks for none.
export const hasEditList = (buffer) => {
  let found = false;
  walkBoxes(buffer, 0, buffer.length, (type) => {
    if (type === "elst") found = true;
  });
  return found;
};

const rotationOf = (stream) => {
  const side = (stream?.side_data_list || []).find(
    (item) => item.rotation !== undefined,
  );
  const value = Number(side?.rotation ?? stream?.tags?.rotate ?? 0);
  return Number.isFinite(value) ? value : 0;
};
const LEVELS = { 3.1: 31, "4.0": 40, 4.1: 41, 4.2: 42 };
const round2 = (value) => Math.round(value * 100) / 100;

// Instagram Reel checks on ffprobe's answer. Returns the stream summary and
// a list of problems (empty when the video is good).
//   profile     - the encoding profile the video was made with
//   expectAudio - the Reel should carry an audio stream (a track, or the
//                 silent AAC track); a video-only Reel is fine without one
//   keyframes   - keyframe times from probeKeyframes (optional)
export const checkReelProbe = (
  probe,
  {
    durationSec,
    bytes,
    buffer,
    profile: profileId,
    expectAudio = true,
    keyframes = null,
  },
) => {
  const profile = profileOf(profileId);
  const streams = probe?.streams || [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const duration = Number(probe?.format?.duration) || 0;
  const problems = [];
  if (!String(probe?.format?.format_name || "").includes("mp4"))
    problems.push("Container is not MP4");
  let fps = null;
  let videoBitRate = null;
  let maxGap = null;
  if (!video) problems.push("No video stream");
  else {
    if (video.codec_name !== "h264") problems.push("Video is not H.264");
    if (video.width !== profile.width || video.height !== profile.height)
      problems.push(
        `Video is ${video.width}x${video.height}, not ${profile.width}x${profile.height}`,
      );
    if (video.pix_fmt !== "yuv420p")
      problems.push("Pixel format is not yuv420p (4:2:0)");
    fps = rate(video.avg_frame_rate || video.r_frame_rate);
    if (Math.abs(fps - profile.fps) > 0.5)
      problems.push(`Frame rate is ${round2(fps)} fps, not ${profile.fps}`);
    if (
      video.r_frame_rate &&
      video.avg_frame_rate &&
      Math.abs(rate(video.r_frame_rate) - rate(video.avg_frame_rate)) > 0.5
    )
      problems.push("Frame rate is variable");
    const sar = String(video.sample_aspect_ratio || "1:1");
    if (sar !== "1:1" && sar !== "0:1")
      problems.push(`Pixels are not square (SAR ${sar})`);
    if (rotationOf(video) !== 0)
      problems.push("Video carries a rotation; it must be upright");
    if (
      video.field_order &&
      !["progressive", "unknown"].includes(video.field_order)
    )
      problems.push("Video is interlaced");
    const wantedProfile = profile.profile === "high" ? "High" : "Main";
    if (video.profile && video.profile !== wantedProfile)
      problems.push(`H.264 profile is ${video.profile}, not ${wantedProfile}`);
    const level = Number(video.level);
    if (Number.isFinite(level) && level > (LEVELS[profile.level] || 41))
      problems.push(`H.264 level ${level / 10} is above ${profile.level}`);
    videoBitRate = Number(video.bit_rate) || null;
    // A short still-image video's average can sit near the cap; allow 15%.
    if (videoBitRate && videoBitRate > profile.maxrateKbps * 1000 * 1.15)
      problems.push(
        `Video bitrate ${Math.round(videoBitRate / 1000)} kb/s is above ${profile.maxrateKbps} kb/s`,
      );
    if (Array.isArray(keyframes)) {
      if (!keyframes.length) problems.push("No keyframes found");
      else {
        // The last stretch runs to the video stream's own end (the file's
        // duration also counts the start delay and the audio).
        const streamEnd = Number(video.duration);
        const end =
          Number.isFinite(streamEnd) && streamEnd > 0 ? streamEnd : duration;
        const points = [...keyframes, Math.max(end, keyframes.at(-1))];
        maxGap = 0;
        for (let i = 1; i < points.length; i += 1)
          maxGap = Math.max(maxGap, points[i] - points[i - 1]);
        maxGap = round2(maxGap);
        if (keyframes[0] > 0.05)
          problems.push("Video doesn't start on a keyframe");
        if (maxGap > MAX_KEYFRAME_GAP_SEC)
          problems.push(
            `Keyframes are ${maxGap} s apart (at most ${MAX_KEYFRAME_GAP_SEC} s)`,
          );
      }
    }
    const videoDuration = Number(video.duration);
    if (
      Number.isFinite(videoDuration) &&
      Math.abs(videoDuration - durationSec) > 0.35
    )
      problems.push(
        `Video stream is ${videoDuration.toFixed(2)} s, expected ${durationSec} s`,
      );
  }
  const audioBitRate = Number(audio?.bit_rate) || null;
  if (audio) {
    if (audio.codec_name !== "aac") problems.push("Audio is not AAC");
    if (audio.profile && audio.profile !== "LC")
      problems.push(`AAC profile is ${audio.profile}, not LC`);
    if (Number(audio.sample_rate) !== AUDIO_SAMPLE_RATE)
      problems.push("Audio is not 48 kHz");
    if (
      audio.channels !== undefined &&
      !(audio.channels >= 1 && audio.channels <= 2)
    )
      problems.push(`Audio has ${audio.channels} channels (1 or 2 allowed)`);
    // AAC's average can overshoot its target slightly; Meta lists 128 kb/s.
    if (audioBitRate && audioBitRate > AUDIO_BITRATE_KBPS * 1000 * 1.1)
      problems.push(
        `Audio bitrate ${Math.round(audioBitRate / 1000)} kb/s is above ${AUDIO_BITRATE_KBPS} kb/s`,
      );
    const audioDuration = Number(audio.duration);
    const videoDuration = Number(video?.duration);
    if (
      Number.isFinite(audioDuration) &&
      Number.isFinite(videoDuration) &&
      Math.abs(audioDuration - videoDuration) > 0.25
    )
      problems.push(
        `Audio (${audioDuration.toFixed(2)} s) and video (${videoDuration.toFixed(2)} s) lengths differ`,
      );
  } else if (expectAudio) problems.push("No audio stream");
  if (Math.abs(duration - durationSec) > 0.35)
    problems.push(
      `Video is ${duration.toFixed(2)} s long, expected ${durationSec} s`,
    );
  if (duration < META_MIN_DURATION || duration > META_MAX_DURATION)
    problems.push("Video length is outside Instagram's 3 s to 15 min");
  if (!bytes || bytes > Math.min(MAX_VIDEO_BYTES, META_MAX_BYTES))
    problems.push("Video file is too large");
  let editList = null;
  if (buffer) {
    if (!moovBeforeMdat(buffer))
      problems.push("Video is not fast-start (moov after mdat)");
    editList = hasEditList(buffer);
    if (editList) problems.push("Video has an edit list");
  }
  return {
    problems,
    summary: {
      profile: profile.id,
      durationSec: round2(duration),
      width: video?.width ?? null,
      height: video?.height ?? null,
      fps: fps === null ? null : round2(fps),
      videoCodec: video?.codec_name || null,
      videoProfile: video?.profile || null,
      videoLevel: Number.isFinite(Number(video?.level))
        ? Number(video.level) / 10
        : null,
      videoBitRate,
      maxKeyframeGapSec: maxGap,
      audioCodec: audio?.codec_name || null,
      audioProfile: audio?.profile || null,
      audioSampleRate: audio ? Number(audio.sample_rate) : null,
      audioChannels: audio?.channels ?? null,
      audioBitRate,
      hasAudio: Boolean(audio),
      editList,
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
