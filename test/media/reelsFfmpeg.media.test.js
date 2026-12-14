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
