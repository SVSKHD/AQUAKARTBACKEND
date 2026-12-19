import { BlogToolError } from "../../services/mcp/errors.js";
import { renderKeyFor } from "../audio/aureonMusic.js";

// Aureon Music for Reels. The Reel (single picture or slides, with all its
// animation) is rendered silent here exactly as before; Aureon then mixes a
// licensed track into that finished video ("video" render mode, the
// picture is only re-encoded, never changed), and the result is checked
// with the same FFprobe rules as our own renders before it replaces the
// silent video.
//
// Aureon is optional. No suitable track, a refused key, an unavailable
// service, a failed or slow mix, or a file that fails our checks: the
// silent Reel is used (unless social.music.silentFallback is off, then the
// render fails with the reason and "Render again" retries). Music is
// settled before the video is "ready", so an approved post is never held
// back or changed by it, and no artwork is ever regenerated for audio.
//
// Temporary Aureon outputs are deleted (DELETE /jobs/{id}) once the mixed
// file is stored here, and cancelled when we give up on a job.

export const MUSIC_SELECTIONS = ["automatic", "manual"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const round2 = (v) => Math.round(v * 100) / 100;

const invalid = (field, message) =>
  new BlogToolError("VALIDATION_FAILED", message, { field });

const num = (value, field, { min, max, fallback }) => {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max)
    throw invalid(field, `${field} must be between ${min} and ${max}`);
  return round2(n);
};

const text = (value, max = 200) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;

// Validates config.music from the CRM or the automation.
export const normalizeMusic = (input) => {
  if (!input) return null;
  const selection = input.selection ?? (input.trackId ? "manual" : "automatic");
  if (!MUSIC_SELECTIONS.includes(selection))
    throw invalid(
      "music.selection",
      `music.selection must be one of ${MUSIC_SELECTIONS.join(", ")}`,
    );
  let trackId = null;
  if (selection === "manual") {
    trackId = String(input.trackId || "");
    if (!ID.test(trackId))
      throw invalid("music.trackId", "Pick a track from Aureon Music");
  }
  return {
    provider: "aureon",
    selection,
    trackId,
    // null: Aureon's recommended segment (automatic) or best segment.
    startSec: num(input.startSec, "music.startSec", {
      min: 0,
      max: 7200,
      fallback: null,
    }),
    volume: num(input.volume, "music.volume", { min: 0, max: 2, fallback: 1 }),
    fadeInSec: num(input.fadeInSec, "music.fadeInSec", {
      min: 0,
      max: 10,
      fallback: 0.5,
    }),
    fadeOutSec: num(input.fadeOutSec, "music.fadeOutSec", {
      min: 0,
      max: 10,
      fallback: 1,
    }),
    mood: text(input.mood, 100),
    // Display only (not part of the config hash).
    title: text(input.title),
    artist: text(input.artist),
  };
};

// The part of config.music that shapes the video (for reelConfigHash).
export const musicDigest = (music) =>
  music
    ? {
        selection: music.selection,
        trackId: music.trackId || null,
        startSec: music.startSec ?? null,
        volume: music.volume,
        fadeInSec: music.fadeInSec,
        fadeOutSec: music.fadeOutSec,
        mood: music.mood || null,
      }
    : null;

export const musicSettingsOf = (settings) => {
  const m = settings?.social?.music || {};
  return {
    provider: m.provider === "library" ? "library" : "aureon",
    autoSelect: m.autoSelect !== false,
    silentFallback: m.silentFallback !== false,
    renderWaitSec: Number(m.renderWaitSec) || 300,
    volume: Number(m.volume) || 1,
    brandTone: m.brandTone || "premium, calm, trustworthy",
  };
};

// Commercially cleared and ready: the only tracks Aquakart may use.
export const usableTrack = (track) =>
  Boolean(track?.id) &&
  (track.status === undefined || track.status === "ready") &&
  track.licence?.eligible_for_commercial_use !== false;

export const licenceSummary = (track) =>
  track?.licence
    ? {
        name: track.licence.name || null,
        url: track.licence.url || null,
        attributionRequired: Boolean(track.licence.attribution_required),
        attributionText: track.licence.attribution_text || null,
      }
    : null;

export const trackSummary = (track) =>
  track
    ? {
        trackId: track.id,
        title: track.title || null,
        artist: track.artist || null,
        provider: track.provider || null,
        durationSec: track.duration_ms ? track.duration_ms / 1000 : null,
        licence: licenceSummary(track),
      }
    : null;

// The brief Aureon's recommender gets: topic, caption, mood and length.
export const recommendBrief = (post, { durationSec, mood, brandTone }) => ({
  title: (post.campaign?.topic || post.title || "Aquakart").slice(0, 300),
  description:
    (post.campaign?.blogTitle || post.caption || "").slice(0, 5000) || null,
  caption: (post.caption || "").slice(0, 2200) || null,
  product_category: "Water treatment",
  brand_tone: (brandTone || "").slice(0, 200) || null,
  mood: mood || null,
  target_duration_seconds: Math.max(1, Math.min(600, durationSec)),
  instrumental_only: true,
  commercial_only: true,
  exclude_recent: true,
  limit: 5,
});

const silentResult = (error, step) => ({
  ok: false,
  step,
  code: error?.code || "MUSIC_FAILED",
  aureonCode: error?.aureonCode || null,
  retryable: error?.retryable === true,
  message: String(error?.message || "Music unavailable").slice(0, 300),
});

export const createReelMusic = ({
  client,
  // (buffer, { durationSec, profile }) → { problems, summary }
  inspect,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  log = console,
}) => {
  const release = async (jobId) => {
    if (!jobId) return false;
    try {
      await client.deleteJob(jobId);
      return true;
    } catch (error) {
      // Aureon expires outputs after 24 h anyway.
      log.error?.("Aureon: job not released:", error?.code || error?.message);
      return false;
    }
  };

  const chooseTrack = async (post, music, { durationSec, brandTone }) => {
    if (music.selection === "manual") {
      const track = await client.track(music.trackId);
      if (!usableTrack(track))
        throw new BlogToolError(
          "MUSIC_NOT_ELIGIBLE",
          "The chosen Aureon track isn't ready or isn't cleared for commercial use",
        );
      return {
        track,
        startSec: music.startSec,
        reasons: ["picked by a person"],
      };
    }
    const answer = await client.recommend(
      recommendBrief(post, { durationSec, mood: music.mood, brandTone }),
    );
    const best = (answer?.items || []).find((item) => usableTrack(item.track));
    if (!best)
      throw new BlogToolError(
        "MUSIC_NO_TRACK",
        "Aureon Music has no suitable licensed track for this post",
      );
    const segmentStart = Number(best.segment?.start_ms);
    return {
      track: best.track,
      startSec:
        music.startSec ??
        (Number.isFinite(segmentStart) ? round2(segmentStart / 1000) : null),
      reasons: (best.reasons || []).slice(0, 5),
      score: best.score ?? null,
      strategy: answer.strategy || null,
    };
  };

  const waitForJob = async (jobId, deadline) => {
    let delay = 2000;
    for (;;) {
      const job = await client.job(jobId);
      if (["succeeded", "failed", "cancelled", "expired"].includes(job.status))
        return job;
      if (now() + delay > deadline) return { ...job, timedOut: true };
      await sleep(delay);
      delay = Math.min(15000, Math.round(delay * 1.5));
    }
  };

  return {
    release,

    // Mixes music into the stored silent video. Never throws: returns
    // { ok: true, buffer, summary, track, jobId, ... } or
    // { ok: false, step, code, message, retryable, track? }.
    // profile: the encoding profile object ({ id, width, height, fps }).
    async mix({
      postId,
      hash,
      post,
      video,
      music,
      profile,
      waitSec = 300,
      brandTone,
    }) {
      const p = profile;
      let chosen = null;
      let jobId = null;
      try {
        chosen = await chooseTrack(post, music, {
          durationSec: video.durationSec,
          brandTone,
        });
      } catch (error) {
        return silentResult(error, "recommend");
      }
      const track = trackSummary(chosen.track);
      try {
        const key = renderKeyFor(
          "aq-reel",
          postId,
          String(hash).slice(0, 16),
          String(video.sha256).slice(0, 16),
          chosen.track.id,
        );
        const accepted = await client.render({
          idempotency_key: key,
          mode: "video",
          video: { url: video.url, duration_seconds: video.durationSec },
          music: {
            track_id: chosen.track.id,
            ...(chosen.startSec !== null && chosen.startSec !== undefined
              ? { start_seconds: chosen.startSec }
              : {}),
            volume: music.volume ?? 1,
            fade_in_seconds: music.fadeInSec ?? 0.5,
            fade_out_seconds: Math.min(
              music.fadeOutSec ?? 1,
              video.durationSec / 2,
            ),
            loop: true,
            mix_with_source: false,
          },
          output: {
            width: p.width,
            height: p.height,
            fps: p.fps,
            duration_seconds: video.durationSec,
            fit: "cover",
            crf: 21,
            preset: "medium",
            audio_bitrate_kbps: 128,
          },
          external_ref: `social-post:${postId}`.slice(0, 128),
          commercial: true,
        });
        jobId = accepted?.job?.id || null;
        if (!jobId)
          throw new BlogToolError("MUSIC_FAILED", "Aureon returned no job");
        const job = await waitForJob(jobId, now() + waitSec * 1000);
        if (job.timedOut) {
          await release(jobId);
          return {
            ...silentResult(
              {
                code: "MUSIC_TIMEOUT",
                retryable: true,
                message: `Aureon didn't finish the music within ${waitSec} s`,
              },
              "render",
            ),
            track,
            jobId,
          };
        }
        if (job.status !== "succeeded") {
          await release(jobId);
          return {
            ...silentResult(
              {
                code: "MUSIC_RENDER_FAILED",
                aureonCode: job.error_code || job.status,
                retryable: false,
                message: `Aureon couldn't mix the music (${job.error_code || job.status})`,
              },
              "render",
            ),
            track,
            jobId,
          };
        }
        const { buffer } = await client.download(job.output);
        const { problems, summary } = await inspect(buffer, {
          durationSec: video.durationSec,
          profile: p.id,
        });
        if (problems.length) {
          await release(jobId);
          return {
            ...silentResult(
              {
                code: "MUSIC_OUTPUT_INVALID",
                retryable: false,
                message: `The mixed video failed our checks: ${problems.slice(0, 4).join("; ")}`,
              },
              "validate",
            ),
            track,
            jobId,
            problems: problems.slice(0, 20),
          };
        }
        return {
          ok: true,
          buffer,
          summary,
          track,
          jobId,
          startSec: chosen.startSec ?? null,
          reasons: chosen.reasons,
          strategy: chosen.strategy || null,
        };
      } catch (error) {
        if (jobId) await release(jobId);
        return {
          ...silentResult(error, jobId ? "download" : "render"),
          track,
          jobId,
        };
      }
    },
  };
};
