// Before/after FFprobe report for Social Automation V3 M1. Renders the same
// 10 s Reel (generated picture + tone, nothing downloaded or uploaded) with
// the encoder settings used before M1 and with each M1 profile, then probes
// every file with FFprobe and checks it with the M1 validator:
//
//   npm run reels:probe-report                 (needs FFmpeg; e.g. Docker)
//   npm run reels:docker-test                  (runs it in the Docker image)
//
// Prints one JSON line per case and a summary table.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FFMPEG,
  buildRenderArgs,
  checkReelProbe,
  expectsAudio,
  probeFile,
  probeKeyframes,
  runProcess,
} from "../social/reels/ffmpeg.js";
import { composeStill } from "../social/reels/renderer.js";
import { normalizeReelConfig } from "../social/reels/settings.js";
import { testPicture, tone } from "./lib/reelTestMedia.js";

// The encoder arguments the renderer used before M1 (RENDERER_VERSION 1),
// kept here only to show the difference.
const legacyArgs = ({ stillPath, audioPath, outPath }) => [
  "-hide_banner",
  "-nostdin",
  "-loglevel",
  "error",
  "-y",
  "-loop",
  "1",
  "-framerate",
  "30",
  "-t",
  "10.000",
  "-i",
  stillPath,
  "-i",
  audioPath,
  "-filter_complex",
  "[0:v]scale=1080:1920,fps=30,setsar=1,format=yuv420p[v];[1:a]atrim=start=1.000:end=11.000,asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=end=10.000,volume=1,afade=t=in:st=0:d=0.500,afade=t=out:st=9.000:d=1.000,apad,atrim=end=10.000[a]",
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
  "30",
  "-g",
  "60",
  "-c:a",
  "aac",
  "-b:a",
  "160k",
  "-ar",
  "48000",
  "-ac",
  "2",
  "-t",
  "10.000",
  "-threads",
  "2",
  "-movflags",
  "+faststart",
  outPath,
];

const withTrack = normalizeReelConfig(
  {
    durationSec: 10,
    audio: {
      audioId: "report",
      startSec: 1,
      endSec: 11,
      fadeInSec: 0.5,
      fadeOutSec: 1,
    },
  },
  { _id: "report", durationSec: 12 },
);
const silentAac = normalizeReelConfig({ durationSec: 10 }, null);
const videoOnly = normalizeReelConfig(
  { durationSec: 10, silentTrack: "none" },
  null,
);

const CASES = [
  {
    name: "before (pre-M1)",
    legacy: true,
    config: withTrack,
    profile: "standard",
  },
  { name: "standard + track", config: withTrack, profile: "standard" },
  {
    name: "compatibility + track",
    config: withTrack,
    profile: "compatibility",
  },
  { name: "fallback + track", config: withTrack, profile: "fallback" },
  { name: "standard silent AAC", config: silentAac, profile: "standard" },
  { name: "standard video-only", config: videoOnly, profile: "standard" },
];

const main = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "reel-probe-report-"));
  const rows = [];
  try {
    const picture = await testPicture();
    const audioPath = path.join(dir, "tone.wav");
    await writeFile(audioPath, tone(12));
    for (const item of CASES) {
      const stillPath = path.join(dir, `${item.profile}.jpg`);
      await writeFile(
        stillPath,
        await composeStill(picture, {
          background: "blur",
          profile: item.profile,
        }),
      );
      const outPath = path.join(dir, `${rows.length}.mp4`);
      const usesTrack = Boolean(item.config.audio);
      const args = item.legacy
        ? legacyArgs({ stillPath, audioPath, outPath })
        : buildRenderArgs({
            config: item.config,
            profile: item.profile,
            stillPath,
            audioPath: usesTrack ? audioPath : null,
            outPath,
          });
      const started = Date.now();
      await runProcess(FFMPEG, args, { timeoutMs: 300000 });
      const renderMs = Date.now() - started;
      const { size } = await stat(outPath);
      const buffer = await readFile(outPath);
      const probe = await probeFile(outPath);
      const keyframes = await probeKeyframes(outPath);
      const { problems, summary } = checkReelProbe(probe, {
        durationSec: 10,
        bytes: size,
        buffer,
        profile: item.profile,
        expectAudio: expectsAudio(item.config),
        keyframes,
      });
      const row = { case: item.name, renderMs, ...summary, problems };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  console.log("\nFFprobe before/after (M1 validator):");
  console.table(
    rows.map((r) => ({
      case: r.case,
      size: `${r.width}x${r.height}`,
      "H.264": `${r.videoProfile} ${r.videoLevel}`,
      "video kb/s": r.videoBitRate ? Math.round(r.videoBitRate / 1000) : "-",
      "max GOP s": r.maxKeyframeGapSec,
      audio: r.hasAudio
        ? `${r.audioCodec} ${r.audioProfile} ${r.audioSampleRate} ${r.audioChannels}ch`
        : "none",
      "audio kb/s": r.audioBitRate ? Math.round(r.audioBitRate / 1000) : "-",
      "edit list": r.editList,
      bytes: r.bytes,
      problems: r.problems.length ? r.problems.join("; ") : "none",
    })),
  );
};

main().catch((error) => {
  console.error(
    JSON.stringify({
      ok: false,
      code: error.code || null,
      message: error.message,
    }),
  );
  process.exit(1);
});
