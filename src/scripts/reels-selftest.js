// Renders one short test Reel on this machine to prove FFmpeg/FFprobe work
// (e.g. inside the production container after a deploy):
//
//   docker exec aquakart-backend npm run reels:selftest
//
// Uses a generated picture and tone. Nothing is uploaded, stored or posted;
// the MP4 is written to the system temp folder and its path printed.
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { createReelRenderer } from "../social/reels/renderer.js";
import { normalizeReelConfig } from "../social/reels/settings.js";

const tone = (seconds, rate = 44100) => {
  const frames = seconds * rate;
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 6000);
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
  const config = normalizeReelConfig(
    {
      durationSec: 6,
      effect: "zoom_in",
      background: "blur",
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
  console.log(
    JSON.stringify(
      { ok: true, renderMs: Date.now() - started, file: out, ...summary },
      null,
      2,
    ),
  );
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
