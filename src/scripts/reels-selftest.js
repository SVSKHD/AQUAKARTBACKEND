// Renders one short test Reel on this machine to prove FFmpeg/FFprobe work
// (e.g. inside the production container after a deploy):
//
//   docker exec aquakartbackend_container npm run reels:selftest
//
// Uses a generated picture and tone. Nothing is uploaded, stored or posted;
// the MP4 is written to the system temp folder and its path printed.
// Checks: the default 10 s still-image Reel with audio (FFprobe + loudness),
// that a silent track is refused, the MP3 preview encoder (libmp3lame), and
// whether the Aureon Audio Library folder is mounted and writable.
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { createReelRenderer } from "../social/reels/renderer.js";
import { normalizeReelConfig } from "../social/reels/settings.js";
import { createLocalFileStore } from "../social/audio/localStore.js";
import { AUREON_REF_PATTERN } from "../social/reels/audioLibrary.js";
import { AUDIO_LIBRARY_ROOT } from "../social/index.js";

const tone = (seconds, rate = 44100, amplitude = 6000) => {
  const frames = seconds * rate;
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i += 1) {
    const value = Math.round(
      Math.sin((2 * Math.PI * 440 * i) / rate) * amplitude,
    );
    data.writeInt16LE(value, i * 4);
    data.writeInt16LE(value, i * 4 + 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
};

const main = async () => {
  const image = await sharp({
    create: { width: 1080, height: 1080, channels: 3, background: "#1565c0" },
  })
    .composite([
      {
        input: Buffer.from(
          '<svg width="1080" height="1080"><circle cx="540" cy="540" r="300" fill="#ffffff"/></svg>',
        ),
      },
    ])
    .png()
    .toBuffer();
  const renderer = createReelRenderer();
  const audio = { buffer: tone(10), format: "wav" };
  const probe = await renderer.probeAudio(audio.buffer, "wav");
  // The defaults: 10 s, same picture throughout, no zoom, no video fade.
  const config = normalizeReelConfig(
    {
      audio: {
        audioId: "selftest",
        startSec: 1,
        endSec: 9,
        fadeInSec: 0.5,
        fadeOutSec: 1,
      },
    },
    { _id: "selftest", durationSec: Number(probe.format.duration) },
  );
  const started = Date.now();
  const { buffer, summary } = await renderer.render({
    image,
    audio,
    config,
    comment: "aquakart-reel:selftest",
  });
  const out = path.join(tmpdir(), `aquakart-reel-selftest-${Date.now()}.mp4`);
  await writeFile(out, buffer);
  const renderMs = Date.now() - started;

  // A silent track must be refused.
  let silentRefused = false;
  try {
    await renderer.render({
      image,
      audio: { buffer: tone(10, 44100, 0), format: "wav" },
      config,
    });
  } catch (error) {
    silentRefused =
      error.code === "RENDER_INVALID" && /silent/.test(error.message);
  }
  const preview = await renderer
    .transcodePreview(audio.buffer, "wav")
    .then((mp3) => ({ ok: mp3.length > 1000, bytes: mp3.length }))
    .catch((error) => ({ ok: false, message: error.message }));
  const aureon = await createLocalFileStore({
    name: "aureon",
    root: AUDIO_LIBRARY_ROOT,
    refPattern: AUREON_REF_PATTERN,
    requireMount: process.env.NODE_ENV === "production",
  }).health();
  const ok =
    silentRefused &&
    preview.ok &&
    summary.durationSec >= 9.7 &&
    summary.durationSec <= 10.3;
  console.log(
    JSON.stringify(
      {
        ok,
        renderMs,
        file: out,
        ...summary,
        silentTrackRefused: silentRefused,
        mp3Preview: preview,
        aureonAudioLibrary: {
          ...aureon,
          note: aureon.ok
            ? undefined
            : "Audio stays on Cloudinary until the folder is mounted",
        },
      },
      null,
      2,
    ),
  );
  if (!ok) process.exit(1);
};

main().catch((error) => {
  console.error(
    JSON.stringify({
      ok: false,
      code: error.code || null,
      message: error.message,
      details: error.details,
    }),
  );
  process.exit(1);
});
