import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createReelRenderer } from "../../src/social/reels/renderer.js";
import {
  PROFILE_IDS,
  normalizeReelConfig,
  profileOf,
} from "../../src/social/reels/settings.js";
import {
  checkReelProbe,
  hasEditList,
  moovBeforeMdat,
  probeFile,
  probeKeyframes,
} from "../../src/social/reels/ffmpeg.js";
import { testPicture, tone } from "../../src/scripts/lib/reelTestMedia.js";

// Real FFmpeg/FFprobe Reel checks (V3 M1). They run where FFmpeg is
// installed, i.e. in the production-equivalent Docker image:
//
//   npm run reels:docker-test
//
// Elsewhere (a Windows dev machine without FFmpeg) they are skipped. Every
// render is checked with the production validator (FFprobe streams and
// keyframes, MP4 boxes, loudness) and then re-probed independently here.

const ffmpegAvailable =
  spawnSync("ffmpeg", ["-hide_banner", "-version"], { stdio: "ignore" })
    .status === 0 &&
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0;
const skip = ffmpegAvailable ? false : "FFmpeg/FFprobe not installed here";

const AUDIO_RECORD = { _id: "media-test", durationSec: 12 };
const withTrack = () =>
  normalizeReelConfig(
    {
      durationSec: 10,
      audio: {
        audioId: "media-test",
        startSec: 1,
        endSec: 11,
        fadeInSec: 0.5,
        fadeOutSec: 1,
      },
    },
    AUDIO_RECORD,
  );

const renderAndReprobe = async ({ config, audio, profile }) => {
  const renderer = createReelRenderer();
  const image = await testPicture();
  const { buffer, summary } = await renderer.render({
    image,
    audio,
    config,
    profile,
    comment: `aquakart-reel:media-test:${profile}`,
  });
  // Independent re-probe of the bytes that would be uploaded.
  const dir = await mkdtemp(path.join(tmpdir(), "reel-media-test-"));
  try {
    const file = path.join(dir, "out.mp4");
    await writeFile(file, buffer);
    const probe = await probeFile(file);
    const keyframes = await probeKeyframes(file);
    return { buffer, summary, probe, keyframes };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

// Keyframes every 2 s (GOP); the last stretch can be up to 3 frames longer
// (B-frame start delay without an edit list, which Meta requires).
const MAX_GOP_SEC = 2 + 3 / 30;

for (const profileId of PROFILE_IDS) {
  test(
    `Real FFmpeg: ${profileId} profile with a licensed-style track passes Meta's checks`,
    { skip },
    async () => {
      const profile = profileOf(profileId);
      const { buffer, summary, probe, keyframes } = await renderAndReprobe({
        config: withTrack(),
        audio: { buffer: tone(12), format: "wav" },
        profile: profileId,
      });
      const again = checkReelProbe(probe, {
        durationSec: 10,
        bytes: buffer.length,
        buffer,
        profile: profileId,
        keyframes,
      });
      assert.deepEqual(again.problems, []);
      assert.equal(summary.width, profile.width);
      assert.equal(summary.height, profile.height);
      assert.equal(summary.fps, 30);
      assert.equal(summary.audioCodec, "aac");
      assert.equal(summary.audioProfile, "LC");
      assert.equal(summary.audioSampleRate, 48000);
      assert.equal(summary.audioChannels, 2);
      assert.ok(
        summary.audioBitRate <= 128000 * 1.1,
        `${summary.audioBitRate}`,
      );
      assert.ok(
        summary.maxKeyframeGapSec <= MAX_GOP_SEC,
        `${summary.maxKeyframeGapSec}`,
      );
      assert.equal(moovBeforeMdat(buffer), true);
      assert.equal(hasEditList(buffer), false);
      assert.ok(summary.audioMaxDb > -45, "audible");
      console.log(JSON.stringify({ profile: profileId, ...summary }));
    },
  );
}

test("Real FFmpeg: silent Reel with a silent AAC track", { skip }, async () => {
  const config = normalizeReelConfig(
    { durationSec: 10, silentTrack: "aac" },
    null,
  );
  const { summary } = await renderAndReprobe({
    config,
    audio: null,
    profile: "standard",
  });
  assert.equal(summary.hasAudio, true);
  assert.equal(summary.audioCodec, "aac");
  assert.equal(summary.audioSampleRate, 48000);
  assert.ok(Math.abs(summary.durationSec - 10) <= 0.35);
  console.log(JSON.stringify({ case: "silent-aac", ...summary }));
});

test(
  "Real FFmpeg: video-only silent Reel has no audio stream and still passes",
  { skip },
  async () => {
    const config = normalizeReelConfig(
      { durationSec: 10, silentTrack: "none" },
      null,
    );
    const { summary, probe } = await renderAndReprobe({
      config,
      audio: null,
      profile: "standard",
    });
    assert.equal(summary.hasAudio, false);
    assert.equal(
      probe.streams.filter((s) => s.codec_type === "audio").length,
      0,
    );
    console.log(JSON.stringify({ case: "video-only", ...summary }));
  },
);

test(
  "Real FFmpeg: a silent file given as the track is refused (no silent 'audio' Reel)",
  { skip },
  async () => {
    await assert.rejects(
      renderAndReprobe({
        config: withTrack(),
        audio: { buffer: tone(12, 44100, 0), format: "wav" },
        profile: "standard",
      }),
      (error) =>
        error.code === "RENDER_INVALID" && /silent/.test(error.message),
    );
  },
);

test(
  "Real FFmpeg: zoom effect keeps the profile's size and keyframe spacing",
  { skip },
  async () => {
    const config = normalizeReelConfig(
      { durationSec: 6, effect: "zoom_in", silentTrack: "aac" },
      null,
    );
    const { summary } = await renderAndReprobe({
      config,
      audio: null,
      profile: "fallback",
    });
    assert.equal(summary.width, 720);
    assert.equal(summary.height, 1280);
    assert.ok(summary.maxKeyframeGapSec <= MAX_GOP_SEC);
  },
);

// Cinematic slide Reel (composition v4): two slides, the rounded reveal,
// silent AAC. The photo moves; the logo, domain and watermark don't.
test(
  "Real FFmpeg: cinematic slide Reel moves the photo while the logo stays pixel-still",
  { skip },
  async () => {
    const { default: sharp } = await import("sharp");
    const { composeSlides, normalizeSlides } =
      await import("../../src/content/creative/slides.js");
    const logo = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><circle cx="150" cy="150" r="120" fill="none" stroke="#fff" stroke-width="26"/><path d="M90 230 L150 80 L210 230" fill="none" stroke="#fff" stroke-width="26"/></svg>`,
      ),
    )
      .png()
      .toBuffer();
    const set = normalizeSlides({
      layout: "cinematic",
      transition: { type: "mask_reveal", durationSec: 0.8 },
      slides: [
        {
          headline: "How long does softener resin last?",
          answer: "Usually 8-10 years with regular regeneration.",
          art: { url: "https://x/1.jpg", sha256: "a1", source: "photo" },
          durationSec: 4,
          motion: "zoom_in",
        },
        {
          headline: "Make it last longer",
          points: ["Keep the brine tank topped up", "Regenerate on schedule"],
          art: { url: "https://x/2.jpg", sha256: "a2", source: "photo" },
          durationSec: 4,
          motion: "parallax",
        },
      ],
    });
    const arts = [
      await testPicture(1024, 1536),
      await sharp(await testPicture(1024, 1536))
        .negate({ alpha: false })
        .toBuffer(),
    ];
    const composed = await composeSlides({
      slides: set.slides,
      arts,
      logo,
      widthPercent: 16,
      layout: "cinematic",
      finish: false,
    });
    const renderer = createReelRenderer();
    const config = { silentTrack: "aac", audio: null, fadeVideo: false };
    const { buffer, summary } = await renderer.renderCinematicSlides({
      slides: set.slides.map((slide, i) => {
        const l = composed[i].layers;
        return {
          back: l.back,
          card: l.card,
          deco: l.deco,
          watermark: l.watermark.layer,
          textParts: l.textParts.map((p) => p.layer),
          durationSec: slide.durationSec,
          motion: slide.motion,
        };
      }),
      brand: composed[0].layers.brand,
      transition: set.transition,
      audio: null,
      config,
      profile: "standard",
      comment: "media-test-cinematic",
    });
    assert.equal(summary.layout, "cinematic");
    assert.equal(summary.slides, 2);
    assert.ok(Math.abs(summary.durationSec - 7.2) < 0.15);
    // Frames at 1 s, 3 s and 6 s: the logo region is identical, the card
    // area is not.
    const dir = await mkdtemp(path.join(tmpdir(), "aquakart-cine-"));
    try {
      const file = path.join(dir, "reel.mp4");
      await writeFile(file, buffer);
      const frame = (t) => {
        const out = spawnSync(
          "ffmpeg",
          [
            "-loglevel",
            "error",
            "-ss",
            String(t),
            "-i",
            file,
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
          ],
          { maxBuffer: 64 * 1024 * 1024 },
        );
        return out.stdout;
      };
      const [a, b, c] = [frame(1), frame(3), frame(6)];
      const box = composed[0].layers.logo.box;
      const region = (buf, r) => {
        let sum = 0;
        let n = 0;
        for (let y = r.y; y < r.y + r.height; y += 2)
          for (let x = r.x; x < r.x + r.width; x += 2) {
            const i = (y * 1080 + x) * 3;
            sum += buf[i] + buf[i + 1] + buf[i + 2];
            n += 3;
          }
        return sum / n;
      };
      const diff = (x, y, r) => Math.abs(region(x, r) - region(y, r));
      // The logo's centre (solid strokes): the same on every slide.
      const centre = {
        x: box.x + Math.round(box.width * 0.4),
        y: box.y + Math.round(box.height * 0.2),
        width: Math.round(box.width * 0.2),
        height: Math.round(box.height * 0.2),
      };
      assert.ok(diff(a, c, centre) < 6, `logo moved ${diff(a, c, centre)}`);
      const photo = { x: 200, y: 400, width: 600, height: 500 };
      assert.ok(diff(a, b, photo) > 0.5, "the photo should move");
      assert.ok(diff(a, c, photo) > 10, "slide 2 shows a different photo");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
