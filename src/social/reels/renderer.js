import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { BlogToolError } from "../../services/mcp/errors.js";
import { DEFAULT_PROFILE, profileOf } from "./settings.js";
import {
  FFMPEG,
  SILENCE_MAX_DB,
  buildPreviewArgs,
  buildRenderArgs,
  buildSlideshowArgs,
  buildCinematicSlideshowArgs,
  slideTimeline,
  checkReelProbe,
  expectsAudio,
  measureVolume,
  probeFile,
  probeKeyframes,
  runProcess,
} from "./ffmpeg.js";

// Renders one Reel: the post's picture fitted whole into a 9:16 frame over
// a background (blurred copy of the picture, or a dark/light brand colour),
// then FFmpeg adds the optional slow zoom and the audio clip, and FFprobe
// validates the result (FFprobe streams + keyframes, MP4 boxes, loudness).
// `profile` is the encoding profile (settings.js ENCODING_PROFILES).
// Works in its own temp folder, always removed.

const BACKGROUND_COLOURS = {
  dark: { r: 11, g: 27, b: 46, alpha: 1 },
  light: { r: 244, g: 247, b: 251, alpha: 1 },
};

// The still frame. Zoom effects get a 2x frame so the zoom stays smooth.
export const composeStill = async (
  image,
  { background, scale = 1, profile = DEFAULT_PROFILE },
) => {
  const size = profileOf(profile);
  const width = size.width * scale;
  const height = size.height * scale;
  let base;
  if (background === "blur") {
    base = await sharp(image)
      .rotate()
      .resize(width, height, { fit: "cover" })
      .blur(30 * scale)
      .modulate({ brightness: 0.62, saturation: 0.9 })
      .toBuffer();
  } else {
    base = await sharp({
      create: {
        width,
        height,
        channels: 4,
        background: BACKGROUND_COLOURS[background] || BACKGROUND_COLOURS.dark,
      },
    })
      .png()
      .toBuffer();
  }
  const picture = await sharp(image)
    .rotate()
    .resize(width, height, { fit: "inside", withoutEnlargement: false })
    .toBuffer({ resolveWithObject: true });
  return sharp(base)
    .composite([
      {
        input: picture.data,
        left: Math.round((width - picture.info.width) / 2),
        top: Math.round((height - picture.info.height) / 2),
      },
    ])
    .flatten({ background: "#000000" })
    .jpeg({ quality: 94, chromaSubsampling: "4:4:4" })
    .toBuffer();
};

const AUDIO_EXT = { mp3: "mp3", wav: "wav", aac: "aac", m4a: "m4a" };

export const createReelRenderer = ({
  run = runProcess,
  probe = (file) => probeFile(file, run),
  volume = (file) => measureVolume(file, run),
  keyframes = (file) => probeKeyframes(file, run),
  tmpRoot = tmpdir(),
  timeoutMs = 10 * 60 * 1000,
} = {}) => ({
  // image: Buffer; audio: { buffer, format } | null; config: normalized
  // settings; profile: encoding profile id. Returns { buffer, summary } or
  // throws RENDER_INVALID with the list of problems and the summary.
  // motionArea: { top, height } (fractions of the frame height) the zoom
  // is limited to, so an editorial headline and logo stay still.
  async render({
    image,
    audio,
    config,
    comment,
    profile = DEFAULT_PROFILE,
    motionArea = null,
  }) {
    const dir = await mkdtemp(path.join(tmpRoot, "aquakart-reel-"));
    try {
      const zoom = config.effect !== "none";
      const stillPath = path.join(dir, "still.jpg");
      await writeFile(
        stillPath,
        await composeStill(image, {
          background: config.background,
          scale: zoom ? 2 : 1,
          profile,
        }),
      );
      let audioPath = null;
      if (config.audio && audio?.buffer) {
        audioPath = path.join(dir, `audio.${AUDIO_EXT[audio.format] || "bin"}`);
        await writeFile(audioPath, audio.buffer);
      }
      const outPath = path.join(dir, "reel.mp4");
      await run(
        FFMPEG,
        buildRenderArgs({
          config,
          profile,
          stillPath,
          audioPath,
          outPath,
          comment,
          motionArea,
        }),
        { timeoutMs },
      );
      const { size } = await stat(outPath);
      const buffer = await readFile(outPath);
      const probed = await probe(outPath);
      const { problems, summary } = checkReelProbe(probed, {
        durationSec: config.durationSec,
        bytes: size,
        buffer,
        profile,
        expectAudio: expectsAudio(config),
        keyframes: await keyframes(outPath),
      });
      // A Reel with audio must actually be audible.
      if (config.audio) {
        const loudness = await volume(outPath);
        summary.audioMaxDb = Number.isFinite(loudness.maxDb)
          ? loudness.maxDb
          : null;
        summary.audioMeanDb = Number.isFinite(loudness.meanDb)
          ? loudness.meanDb
          : null;
        if (loudness.maxDb === null)
          problems.push("The audio level couldn't be measured");
        else if (!(loudness.maxDb > SILENCE_MAX_DB))
          problems.push(
            `The audio is silent (loudest ${Number.isFinite(loudness.maxDb) ? loudness.maxDb.toFixed(1) : "-inf"} dB)`,
          );
      }
      if (problems.length)
        throw new BlogToolError(
          "RENDER_INVALID",
          `The video failed its checks: ${problems.join("; ")}`,
          { problems, summary },
        );
      return { buffer, summary };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },

  // Slide Reel: per slide the plate (photo on navy) and the text layer,
  // the real logo with its place, the transition, the audio or none.
  // Layers are 1080x1920; other profiles get them scaled. Same checks and
  // result as render().
  async renderSlides({
    slides,
    logo,
    transition,
    audio,
    config,
    comment,
    profile = DEFAULT_PROFILE,
  }) {
    const size = profileOf(profile);
    const dir = await mkdtemp(path.join(tmpRoot, "aquakart-slides-"));
    try {
      const prepared = [];
      for (const [index, slide] of slides.entries()) {
        const moving = slide.motion && slide.motion !== "still";
        const scale = moving ? 2 : 1;
        const platePath = path.join(dir, `plate-${index}.jpg`);
        await writeFile(
          platePath,
          await sharp(slide.plate)
            .resize(size.width * scale, size.height * scale, { fit: "fill" })
            .flatten({ background: "#04192B" })
            .jpeg({ quality: 94, chromaSubsampling: "4:4:4" })
            .toBuffer(),
        );
        const textPath = path.join(dir, `text-${index}.png`);
        await writeFile(
          textPath,
          await sharp(slide.text)
            .resize(size.width, size.height, { fit: "fill" })
            .png()
            .toBuffer(),
        );
        prepared.push({
          platePath,
          textPath,
          durationSec: slide.durationSec,
          motion: slide.motion,
        });
      }
      const k = size.width / 1080;
      const logoPath = path.join(dir, "logo.png");
      const logoMeta = await sharp(logo.data).metadata();
      await writeFile(
        logoPath,
        k === 1
          ? logo.data
          : await sharp(logo.data)
              .resize(Math.round(logoMeta.width * k))
              .png()
              .toBuffer(),
      );
      const even = (v) => Math.round(v * k);
      let audioPath = null;
      if (config.audio && audio?.buffer) {
        audioPath = path.join(dir, `audio.${AUDIO_EXT[audio.format] || "bin"}`);
        await writeFile(audioPath, audio.buffer);
      }
      const outPath = path.join(dir, "reel.mp4");
      const { total } = slideTimeline(prepared, transition);
      await run(
        FFMPEG,
        buildSlideshowArgs({
          slides: prepared,
          logo: { path: logoPath, x: even(logo.x), y: even(logo.y) },
          transition,
          config,
          profile,
          audioPath,
          outPath,
          comment,
        }),
        { timeoutMs },
      );
      const { size: bytes } = await stat(outPath);
      const buffer = await readFile(outPath);
      const { problems, summary } = checkReelProbe(await probe(outPath), {
        durationSec: total,
        bytes,
        buffer,
        profile,
        expectAudio: expectsAudio(config),
        keyframes: await keyframes(outPath),
      });
      if (config.audio) {
        const loudness = await volume(outPath);
        summary.audioMaxDb = Number.isFinite(loudness.maxDb)
          ? loudness.maxDb
          : null;
        summary.audioMeanDb = Number.isFinite(loudness.meanDb)
          ? loudness.meanDb
          : null;
        if (!(loudness.maxDb > SILENCE_MAX_DB))
          problems.push("The audio is silent");
      }
      summary.slides = slides.length;
      if (problems.length)
        throw new BlogToolError(
          "RENDER_INVALID",
          `The video failed its checks: ${problems.join("; ")}`,
          { problems, summary },
        );
      return { buffer, summary };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },

  // Cinematic slide Reel (composition v4): per slide the layers of
  // composeCinematicLayers (back, card photo + mask + box, deco,
  // watermark, staggered text parts), the brand layer (domain + logo,
  // stationary), the transition and the audio or none. Layers are made for
  // 1080x1920; other profiles get them scaled. Same checks as render().
  async renderCinematicSlides({
    slides,
    brand,
    transition,
    audio,
    config,
    comment,
    profile = DEFAULT_PROFILE,
  }) {
    const size = profileOf(profile);
    const k = size.width / 1080;
    const even = (v) => Math.max(2, Math.round((v * k) / 2) * 2);
    const dir = await mkdtemp(path.join(tmpRoot, "aquakart-cinematic-"));
    const png = (buffer, w, h) =>
      sharp(buffer).resize(w, h, { fit: "fill" }).png().toBuffer();
    try {
      const prepared = [];
      for (const [i, slide] of slides.entries()) {
        const card = {
          x: even(slide.card.box.x),
          y: even(slide.card.box.y),
          width: even(slide.card.box.width),
          height: even(slide.card.box.height),
        };
        const file = (name) => path.join(dir, `${name}-${i}`);
        const backPath = `${file("back")}.jpg`;
        await writeFile(
          backPath,
          await sharp(slide.back)
            .resize(size.width * 2, size.height * 2, { fit: "fill" })
            .flatten({ background: "#04192B" })
            .jpeg({ quality: 90 })
            .toBuffer(),
        );
        const cardPath = `${file("card")}.jpg`;
        await writeFile(
          cardPath,
          await sharp(slide.card.photo)
            .resize(card.width * 2, card.height * 2, { fit: "fill" })
            .flatten({ background: "#04192B" })
            .jpeg({ quality: 93, chromaSubsampling: "4:4:4" })
            .toBuffer(),
        );
        const maskPath = `${file("mask")}.png`;
        await writeFile(
          maskPath,
          await sharp(slide.card.mask)
            .resize(card.width, card.height, { fit: "fill" })
            .flatten({ background: "#000000" })
            .greyscale()
            .png()
            .toBuffer(),
        );
        const decoPath = `${file("deco")}.png`;
        await writeFile(
          decoPath,
          await png(slide.deco, size.width, size.height),
        );
        const watermarkPath = `${file("mark")}.png`;
        await writeFile(
          watermarkPath,
          await png(slide.watermark, size.width, size.height),
        );
        const parts = [];
        for (const [j, part] of slide.textParts.entries()) {
          const partPath = `${file(`text${j}`)}.png`;
          await writeFile(partPath, await png(part, size.width, size.height));
          parts.push(partPath);
        }
        prepared.push({
          backPath,
          cardPath,
          maskPath,
          decoPath,
          watermarkPath,
          parts,
          card,
          durationSec: slide.durationSec,
          motion: slide.motion,
        });
      }
      const brandPath = path.join(dir, "brand.png");
      await writeFile(brandPath, await png(brand, size.width, size.height));
      let audioPath = null;
      if (config.audio && audio?.buffer) {
        audioPath = path.join(dir, `audio.${AUDIO_EXT[audio.format] || "bin"}`);
        await writeFile(audioPath, audio.buffer);
      }
      const outPath = path.join(dir, "reel.mp4");
      const { total } = slideTimeline(prepared, {
        ...transition,
        type: transition?.type === "cut" ? "cut" : "crossfade",
      });
      await run(
        FFMPEG,
        buildCinematicSlideshowArgs({
          slides: prepared,
          brandPath,
          transition,
          config,
          profile,
          audioPath,
          outPath,
          comment,
        }),
        { timeoutMs },
      );
      const { size: bytes } = await stat(outPath);
      const buffer = await readFile(outPath);
      const { problems, summary } = checkReelProbe(await probe(outPath), {
        durationSec: total,
        bytes,
        buffer,
        profile,
        expectAudio: expectsAudio(config),
        keyframes: await keyframes(outPath),
      });
      if (config.audio) {
        const loudness = await volume(outPath);
        summary.audioMaxDb = Number.isFinite(loudness.maxDb)
          ? loudness.maxDb
          : null;
        summary.audioMeanDb = Number.isFinite(loudness.meanDb)
          ? loudness.meanDb
          : null;
        if (!(loudness.maxDb > SILENCE_MAX_DB))
          problems.push("The audio is silent");
      }
      summary.slides = slides.length;
      summary.layout = "cinematic";
      if (problems.length)
        throw new BlogToolError(
          "RENDER_INVALID",
          `The video failed its checks: ${problems.join("; ")}`,
          { problems, summary },
        );
      return { buffer, summary };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },

  // A finished MP4 made elsewhere (Aureon Music's mix of our silent Reel):
  // the same FFprobe, keyframe and loudness checks as our own renders.
  // Returns { problems, summary }; never throws for a bad file.
  async inspect(buffer, { durationSec, profile = DEFAULT_PROFILE }) {
    const dir = await mkdtemp(path.join(tmpRoot, "aquakart-reel-"));
    try {
      const file = path.join(dir, "mixed.mp4");
      await writeFile(file, buffer);
      let probed;
      try {
        probed = await probe(file);
      } catch (error) {
        return {
          problems: [
            `The file couldn't be read (${error?.message || "ffprobe failed"})`,
          ],
          summary: null,
        };
      }
      const { problems, summary } = checkReelProbe(probed, {
        durationSec,
        bytes: buffer.length,
        buffer,
        profile,
        expectAudio: true,
        keyframes: await keyframes(file).catch(() => null),
      });
      const loudness = await volume(file).catch(() => ({ maxDb: null }));
      summary.audioMaxDb = Number.isFinite(loudness.maxDb)
        ? loudness.maxDb
        : null;
      summary.audioMeanDb = Number.isFinite(loudness.meanDb)
        ? loudness.meanDb
        : null;
      if (!(loudness.maxDb > SILENCE_MAX_DB))
        problems.push("The music is silent or couldn't be measured");
      return { problems, summary };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },

  // Audio Library: an MP3 preview for codecs browsers may not play.
  async transcodePreview(buffer, format) {
    const dir = await mkdtemp(path.join(tmpRoot, "aquakart-audio-"));
    try {
      const input = path.join(dir, `upload.${AUDIO_EXT[format] || "bin"}`);
      const output = path.join(dir, "preview.mp3");
      await writeFile(input, buffer);
      await run(FFMPEG, buildPreviewArgs(input, output), { timeoutMs: 120000 });
      return await readFile(output);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },

  // Audio Library: ffprobe an uploaded file.
  async probeAudio(buffer, format) {
    const dir = await mkdtemp(path.join(tmpRoot, "aquakart-audio-"));
    try {
      const file = path.join(dir, `upload.${AUDIO_EXT[format] || "bin"}`);
      await writeFile(file, buffer);
      return await probe(file);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },
});
