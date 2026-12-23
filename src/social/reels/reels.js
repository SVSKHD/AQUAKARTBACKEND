import { createHash } from "node:crypto";
import { BlogToolError } from "../../services/mcp/errors.js";
import {
  contentKeyOf,
  isReelArtwork,
  revisionOf,
} from "../../services/mcp/socialTools.js";
import {
  AUDIO_MODES,
  DEFAULT_PROFILE,
  PROFILE_IDS,
  profileOf,
  audioModeOf,
  normalizeReelConfig,
  reelConfigHash,
} from "./settings.js";
import { errorRecord } from "../../services/mcp/metaErrors.js";
import { defaultSegment } from "../audio/recommend.js";
import { REEL_FOLDER } from "./storage.js";
import { audioView } from "./audioLibrary.js";
import { musicSettingsOf } from "./music.js";
import {
  composeSlides,
  normalizeSlides,
  totalDuration,
} from "../../content/creative/slides.js";
import { reelView, reelVideoReady } from "../views.js";

export { reelView, reelVideoReady };

// Reels for social posts: save the render settings (which queues a render
// and invalidates the previous video, approval and any schedule), render
// queued Reels one at a time (the "social-reel-render" scheduled job), and
// turn a Reel back into a picture post. Rendering never publishes.
// "Post as a picture" (usePicture) also works for 9:16 Reel artwork: the
// post gets a 4:5 feed version (makeFeedMedia) and keeps the original in
// post.reelArtwork, which a later Reel uses again.
// Audio modes (V3 M1): automatic (the server picks a licensed track; when
// none fits the Reel is silent), manual (a person picked the track) and
// none (silent on purpose). Silent Reels are allowed unless an administrator
// switched them off; then a track-less automatic Reel waits for audio.
// Slide Reels (config.mode "slides", creative/slides.js) never wait for
// audio: they render silent when no track fits or a track can't be read.

// Slide 1's text has faded in by then: Instagram's cover frame.
export const SLIDE_COVER_MS = 1500;

const MAX_RENDER_ATTEMPTS = 3;
const RENDER_LEASE_MS = 15 * 60 * 1000;
const EDITABLE = ["draft", "rejected", "approved"];
const MAX_HISTORY = 40;
const RETRYABLE_RENDER = new Set([
  "STORAGE_UNAVAILABLE",
  "META_TIMEOUT",
  "DOWNLOAD_FAILED",
  "IMAGE_DOWNLOAD_FAILED",
  "RENDER_TIMEOUT",
]);

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
// Retried renders wait 1, 2, 4... minutes.
const renderBackoffMs = (attempts) =>
  Math.min(2 ** Math.max(0, attempts - 1) * 60000, 15 * 60000);
export const NO_TRACK_NOTE =
  "No licensed track in the Audio Library fits this post yet, so the Reel is silent";
export const AUTO_MUSIC_OFF_NOTE =
  "Automatic music is switched off in Settings, so the Reel is silent";

// Which audio mode a save asks for. Older callers send autoAudio or just a
// track (or nothing).
const requestedMode = (input) => {
  if (input?.audioMode !== undefined) {
    if (!AUDIO_MODES.includes(input.audioMode))
      throw new BlogToolError(
        "VALIDATION_FAILED",
        `audioMode must be one of ${AUDIO_MODES.join(", ")}`,
        { field: "audioMode" },
      );
    return input.audioMode;
  }
  if (input?.autoAudio === true) return "automatic";
  return input?.audio?.audioId ? "manual" : "none";
};

export const createReelService = ({
  store,
  audioLibrary,
  renderer,
  storage,
  fetchImage,
  fetchAudio,
  kickRender = async () => {},
  getSettings = async () => ({}),
  clock = () => new Date(),
  audit = async () => {},
  log = console,
  // (art media snapshot) → stored 4:5 media snapshot; see feedPicture.js.
  makeFeedMedia = null,
  // (https url) → Buffer of the real logo file (slide Reels draw it).
  fetchLogo = null,
  // Aureon Music (src/social/reels/music.js) and whether its base URL and
  // key are stored. Without them automatic Reels use the Audio Library.
  music = null,
  aureonConfigured = async () => false,
}) => {
  const event = (status, by, note) => ({
    status,
    at: clock(),
    by: by ? String(by) : undefined,
    ...(note ? { note: String(note).slice(0, 300) } : {}),
  });
  const pushHistory = (...events) => ({
    history: { $each: events, $slice: -MAX_HISTORY },
  });

  const loadPost = async (postId) => {
    const post = await store.findSocialPost(postId);
    if (!post)
      throw new BlogToolError(
        "SOCIAL_POST_NOT_FOUND",
        "No social post with that id",
      );
    return post;
  };
  const checkRevision = (post, expectedRevision) => {
    if (expectedRevision && expectedRevision !== revisionOf(post))
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed since you read it; reload and retry",
        { currentRevision: revisionOf(post) },
      );
  };
  const assertEditable = (post) => {
    // A video imported through MCP is final: no settings, no re-render;
    // a new file replaces it (aquakart_update_social_draft reelUploadId).
    if (post.reel?.external?.sourceSha256)
      throw new BlogToolError(
        "REEL_EXTERNAL",
        "This Reel's video was made outside Aquakart; its settings can't be changed here. Replace the video with a new upload instead.",
      );
    if (!EDITABLE.includes(post.status))
      throw new BlogToolError(
        "SOCIAL_POST_NOT_EDITABLE",
        `A ${post.status} post can't be changed`,
        { status: post.status },
      );
    if (!post.platforms?.includes("instagram"))
      throw new BlogToolError(
        "PLATFORM_NOT_SUPPORTED",
        "Reels are for Instagram posts",
      );
    if (!post.media?.imageUrl || !post.media?.sha256)
      throw new BlogToolError("VALIDATION_FAILED", "The post has no picture");
  };

  // Fields that drop the approval and any pending schedule.
  const invalidate = (post) => ({
    status: "draft",
    ...(post.publishSchedule?.state === "scheduled"
      ? {
          "publishSchedule.state": "cancelled",
          "publishSchedule.note": "Cancelled because the post changed",
          "publishSchedule.finishedAt": clock(),
        }
      : {}),
  });

  const dropVideo = async (post, keepPublicId) => {
    const old = post?.reel?.render?.video?.publicId;
    if (old && old !== keepPublicId)
      await storage
        .destroyVideo(old)
        .catch((error) =>
          log.error?.("Reel: old video not deleted:", error?.message),
        );
  };

  const reelSettings = async () =>
    (await getSettings().catch(() => ({})))?.social?.reels || {};
  // Silent Reels are on unless an administrator switched them off.
  const allowSilent = async () =>
    (await reelSettings()).allowSilentPublish !== false;
  const profileSetting = async () => {
    const id = (await reelSettings()).profile;
    return PROFILE_IDS.includes(id) ? id : DEFAULT_PROFILE;
  };
  const topicOf = (post) => post.campaign?.topic || post.title || "";
  const musicSettings = async () =>
    musicSettingsOf(await getSettings().catch(() => ({})));
  // Aureon is the music provider for this Reel: chosen in Settings and set
  // up (base URL and key stored).
  const aureonActive = async (settings) =>
    Boolean(
      music &&
      settings.provider === "aureon" &&
      (await aureonConfigured().catch(() => false)),
    );

  // A track for a Reel the server picks the audio for (automation, or "Pick
  // audio for me"): the best recommendation, with a segment the length of
  // the video. null when the library has nothing usable.
  const pickAudio = async (
    post,
    durationSec,
    { exclude = [], fade = true } = {},
  ) => {
    if (!audioLibrary.recommend) return null;
    const [best] = await audioLibrary.recommend({
      topic: topicOf(post),
      exclude,
      limit: 1,
    });
    if (!best) return null;
    const segment = defaultSegment(best.audio, durationSec);
    return {
      audioId: best.audio.audioId,
      ...segment,
      volume: 1,
      fadeInSec: fade ? 0.5 : 0,
      fadeOutSec: fade ? 1 : 0,
      reasons: best.reasons,
    };
  };

  const withAudio = async (post) => {
    const audioId = post?.reel?.config?.audio?.audioId;
    if (!audioId) return null;
    try {
      return audioView(await audioLibrary.load(audioId));
    } catch (_error) {
      return { audioId, title: "Removed audio", missing: true };
    }
  };

  return {
    reelView,
    withAudio,

    // Save Reel settings for a post and queue its video. Same settings as
    // the current ready/queued video → nothing changes (no new render).
    async saveReel({ postId, expectedRevision, config }, ctx) {
      const loaded = await loadPost(postId);
      checkRevision(loaded, expectedRevision);
      assertEditable(loaded);
      // A picture made from Reel artwork goes back to the 9:16 original.
      const art = loaded.reelArtwork?.sha256 ? loaded.reelArtwork : null;
      const post = art ? { ...loaded, media: art } : loaded;
      const settings = await reelSettings();
      const silentOk = settings.allowSilentPublish !== false;
      const audioMode = requestedMode(config);
      const autoAudio = audioMode === "automatic";
      // Slide Reels: slides from the request, or the saved ones when only
      // the audio or the transition changes.
      const slidesMode = config?.mode === "slides";
      const savedSlides =
        post.reel?.config?.mode === "slides" ? post.reel.config : null;
      let input = {
        ...(config || {}),
        ...(slidesMode
          ? {
              slides: config.slides ?? savedSlides?.slides,
              transition: config.transition ?? savedSlides?.transition,
              layout: config.layout ?? savedSlides?.layout,
            }
          : {}),
        silentTrack:
          config?.silentTrack ??
          (settings.silentTrack === "none" ? "none" : "aac"),
      };
      if (slidesMode) {
        const set = normalizeSlides(input);
        input = {
          ...input,
          durationSec: totalDuration(set.slides, set.transition),
        };
      }
      let pick = null;
      if (audioMode === "none") {
        if (!silentOk && !slidesMode)
          throw new BlogToolError(
            "SILENT_REELS_OFF",
            "Silent Reels are switched off in Blog Automation → Settings; pick a track or use automatic audio",
          );
        input = { ...input, audio: null };
      }
      if (
        audioMode === "manual" &&
        !input.audio?.audioId &&
        !input.music?.trackId
      )
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "Pick a track from the Audio Library or Aureon Music",
          { field: "audio.audioId" },
        );
      // Aureon Music: a manual pick (config.music.trackId), or automatic
      // music chosen by Aureon when the video is rendered.
      const musicSet = await musicSettings();
      const aureon = await aureonActive(musicSet);
      let musicNote = null;
      if (
        audioMode === "manual" &&
        input.music?.trackId &&
        !input.audio?.audioId
      ) {
        if (!aureon)
          throw new BlogToolError(
            "AUREON_NOT_CONFIGURED",
            "Aureon Music isn't set up (or Settings use the Audio Library); pick a track from the Audio Library instead",
          );
        input = {
          ...input,
          audio: null,
          music: { ...input.music, selection: "manual" },
        };
      } else if (audioMode !== "automatic" || input.audio?.audioId) {
        input = { ...input, music: null };
      }
      if (autoAudio && !input.audio?.audioId) {
        if (aureon) {
          input = {
            ...input,
            audio: null,
            music: musicSet.autoSelect
              ? {
                  selection: "automatic",
                  volume: musicSet.volume,
                  fadeInSec: input.audioFade === false ? 0 : 0.5,
                  fadeOutSec: input.audioFade === false ? 0 : 1,
                }
              : null,
          };
          if (!musicSet.autoSelect) musicNote = AUTO_MUSIC_OFF_NOTE;
        } else {
          input = { ...input, music: null };
          pick = await pickAudio(post, Number(input.durationSec) || 10, {
            fade: input.audioFade !== false,
          });
          if (pick) {
            const { reasons: _reasons, ...clip } = pick;
            input = { ...input, audio: clip };
          }
        }
      }
      const audio = input?.audio?.audioId
        ? await audioLibrary.load(input.audio.audioId).catch(() => null)
        : null;
      const normalized = normalizeReelConfig(input, audio);
      // Only an automatic single Reel with no fitting track while silent
      // Reels are off waits for audio; otherwise it is rendered silent.
      const waiting =
        !normalized.audio && !normalized.music && !silentOk && !slidesMode;
      const audioNote =
        musicNote ||
        (autoAudio && !normalized.audio && !normalized.music && !waiting
          ? NO_TRACK_NOTE
          : null);
      const profile = PROFILE_IDS.includes(settings.profile)
        ? settings.profile
        : DEFAULT_PROFILE;
      const hash = reelConfigHash(normalized, {
        imageSha: post.media.sha256,
        audioSha: audio?.sha256,
      });
      const renderStatus = post.reel?.render?.status;
      if (
        post.format === "reel" &&
        post.reel?.configHash === hash &&
        post.reel?.render?.configHash === hash &&
        ["queued", "rendering", "ready", "waiting_audio"].includes(
          renderStatus,
        ) &&
        audioModeOf(post.reel) === audioMode
      )
        return { post, unchanged: true };

      const now = clock();
      const updated = await store.updateSocialPost(
        postId,
        { status: post.status, updatedAt: post.updatedAt ?? null },
        {
          $set: {
            ...invalidate(post),
            format: "reel",
            ...(art
              ? {
                  media: art,
                  contentKey: contentKeyOf(
                    art.sha256,
                    post.caption || "",
                    post.platforms || [],
                  ),
                }
              : {}),
            "reel.config": normalized,
            "reel.configHash": hash,
            "reel.coverOffsetMs": slidesMode ? SLIDE_COVER_MS : null,
            // Entering slide mode keeps the single-picture settings.
            ...(slidesMode &&
            post.format === "reel" &&
            post.reel?.config &&
            post.reel.config.mode !== "slides"
              ? { "reel.singleConfig": post.reel.config }
              : {}),
            // Leaving slide mode keeps the slides for the way back.
            ...(!slidesMode && post.reel?.config?.mode === "slides"
              ? { "reel.slidesConfig": post.reel.config }
              : {}),
            "reel.autoAudio": autoAudio,
            "reel.audioMode": audioMode,
            "reel.audioNote": audioNote,
            "reel.shareToFeed": settings.shareToFeed !== false,
            "reel.audioPick": pick
              ? { reasons: pick.reasons, pickedAt: now }
              : null,
            "reel.updatedBy": ctx.auth.adminUserId,
            "reel.configuredAt": now,
            "reel.render": {
              status: waiting ? "waiting_audio" : "queued",
              configHash: hash,
              attempts: 0,
              profile,
              queuedAt: now,
            },
          },
          $push: pushHistory(
            event(
              "draft",
              ctx.auth.adminUserId,
              waiting
                ? "reel settings changed; waiting for audio"
                : audioNote
                  ? "reel settings changed; no fitting track, silent video queued"
                  : "reel settings changed; video queued",
            ),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed while saving; reload and retry",
        );
      if (art)
        await store.updateSocialPost(
          postId,
          {},
          { $unset: { reelArtwork: "" } },
        );
      await dropVideo(post);
      if (
        normalized.audio?.audioId &&
        normalized.audio.audioId !== post.reel?.config?.audio?.audioId
      )
        await audioLibrary.markUsed?.(normalized.audio.audioId);
      await audit({
        action: "crm.social.reel.configure",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_post",
        resourceId: postId,
        metadata: {
          configHash: hash,
          audioId: normalized.audio?.audioId || null,
          audioMode,
        },
      });
      if (!waiting) await kickRender().catch(() => {});
      return { post: updated, unchanged: false };
    },

    // Reels waiting for audio that the server may pick for: once the
    // library has a usable track, pick it and queue the video. Runs with the
    // render job and after every new library track. Never touches a Reel a
    // person set the audio for.
    // With silent Reels allowed (the default), a waiting Reel with no
    // fitting track is queued as a silent video instead of waiting forever.
    async resumeWaitingForAudio({ max = 10 } = {}) {
      const waiting = await store.findWaitingForAudio(max);
      let resumed = 0;
      const silentOk = waiting.length ? await allowSilent() : false;
      const profile = waiting.length ? await profileSetting() : DEFAULT_PROFILE;
      for (const post of waiting) {
        const config = post.reel?.config || {};
        const pick = await pickAudio(post, config.durationSec || 10);
        if (!pick && silentOk) {
          const normalized = normalizeReelConfig(
            { ...config, audio: null },
            null,
          );
          const hash = reelConfigHash(normalized, {
            imageSha: post.media?.sha256,
          });
          const now = clock();
          const updated = await store.updateSocialPost(
            String(post._id),
            {
              "reel.render.status": "waiting_audio",
              updatedAt: post.updatedAt ?? null,
            },
            {
              $set: {
                "reel.config": normalized,
                "reel.configHash": hash,
                "reel.audioMode": "automatic",
                "reel.audioNote": NO_TRACK_NOTE,
                "reel.render": {
                  status: "queued",
                  configHash: hash,
                  attempts: 0,
                  profile,
                  queuedAt: now,
                },
              },
              $push: pushHistory(
                event(
                  post.status,
                  null,
                  "no fitting track; silent video queued (silent Reels are on)",
                ),
              ),
            },
          );
          if (updated) resumed += 1;
          continue;
        }
        if (!pick) break; // nothing in the library yet
        const { reasons, ...clip } = pick;
        const audio = await audioLibrary.load(clip.audioId).catch(() => null);
        if (!audio) continue;
        const normalized = normalizeReelConfig(
          { ...config, audio: clip },
          audio,
        );
        const hash = reelConfigHash(normalized, {
          imageSha: post.media?.sha256,
          audioSha: audio.sha256,
        });
        const now = clock();
        const updated = await store.updateSocialPost(
          String(post._id),
          {
            "reel.render.status": "waiting_audio",
            updatedAt: post.updatedAt ?? null,
          },
          {
            $set: {
              "reel.config": normalized,
              "reel.configHash": hash,
              "reel.audioPick": { reasons, pickedAt: now },
              "reel.audioMode": "automatic",
              "reel.audioNote": null,
              "reel.render": {
                status: "queued",
                configHash: hash,
                attempts: 0,
                profile,
                queuedAt: now,
              },
            },
            $push: pushHistory(
              event(
                post.status,
                null,
                `audio picked: ${audio.title}; video queued`,
              ),
            ),
          },
        );
        if (updated) {
          resumed += 1;
          await audioLibrary.markUsed?.(clip.audioId);
        }
      }
      if (resumed) await kickRender().catch(() => {});
      return { resumed };
    },

    // Queue the same settings again after a failed render.
    async rerender({ postId, expectedRevision }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      assertEditable(post);
      if (post.format !== "reel" || !post.reel?.configHash)
        throw new BlogToolError(
          "REEL_NOT_CONFIGURED",
          "This post is not a Reel",
        );
      if (post.reel.render?.status !== "failed")
        throw new BlogToolError(
          "RENDER_NOT_FAILED",
          "Only a failed video can be rendered again; change a setting to make a new one",
          { status: post.reel.render?.status || null },
        );
      const updated = await store.updateSocialPost(
        postId,
        { "reel.render.status": "failed", updatedAt: post.updatedAt ?? null },
        {
          $set: {
            ...invalidate(post),
            "reel.render": {
              status: "queued",
              configHash: post.reel.configHash,
              attempts: 0,
              profile: post.reel.render?.profile || (await profileSetting()),
              queuedAt: clock(),
            },
          },
          $push: pushHistory(
            event("draft", ctx.auth.adminUserId, "video queued again"),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await kickRender().catch(() => {});
      return { post: updated };
    },

    // Back to a picture post: the video is deleted, approval drops.
    // Whether the server could pick audio for this post right now.
    async audioAvailable(postId) {
      const post = await loadPost(postId);
      const settings = await getSettings().catch(() => ({}));
      const musicSet = musicSettingsOf(settings);
      if ((await aureonActive(musicSet)) && musicSet.autoSelect) return true;
      return Boolean(
        await pickAudio(post, settings?.social?.reels?.durationSec || 10),
      );
    },

    // Post as a picture, no video: Reel settings and video are dropped. 9:16
    // Reel artwork is replaced by a 4:5 feed version (Instagram feed pictures
    // must be 4:5 to 1.91:1); the original is kept for a later Reel. Needs
    // approval again, like any change.
    async usePicture({ postId, expectedRevision, note }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      assertEditable(post);
      const needsFeed = isReelArtwork(post.media);
      if (!needsFeed && post.format !== "reel")
        return { post, unchanged: true };
      if (needsFeed && !makeFeedMedia)
        throw new BlogToolError(
          "NOT_CONFIGURED",
          "Making the 4:5 picture isn't available on this server",
        );
      const feed = needsFeed ? await makeFeedMedia(post.media) : null;
      const updated = await store.updateSocialPost(
        postId,
        { status: post.status, updatedAt: post.updatedAt ?? null },
        {
          $set: {
            ...invalidate(post),
            format: "image",
            ...(feed
              ? {
                  media: feed,
                  reelArtwork: post.media,
                  contentKey: contentKeyOf(
                    feed.sha256,
                    post.caption || "",
                    post.platforms || [],
                  ),
                }
              : {}),
          },
          $unset: { reel: "" },
          $push: pushHistory(
            event(
              "draft",
              ctx.auth.adminUserId,
              note ||
                (feed
                  ? "posting as a picture (4:5 version of the Reel artwork), no video"
                  : "changed back to a picture post"),
            ),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await dropVideo(post);
      await audit({
        action: "crm.social.picture",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_post",
        resourceId: postId,
        metadata: { feedMediaId: feed ? String(feed.mediaId) : null },
      });
      return { post: updated, unchanged: false };
    },

    async removeReel({ postId, expectedRevision }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      assertEditable(post);
      if (post.format !== "reel") return { post, unchanged: true };
      const updated = await store.updateSocialPost(
        postId,
        { status: post.status, updatedAt: post.updatedAt ?? null },
        {
          $set: { ...invalidate(post), format: "image" },
          $unset: { reel: "" },
          $push: pushHistory(
            event(
              "draft",
              ctx.auth.adminUserId,
              "changed back to a picture post",
            ),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await dropVideo(post);
      await audit({
        action: "crm.social.reel.remove",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_post",
        resourceId: postId,
      });
      return { post: updated, unchanged: false };
    },

    // One render (the scheduled job calls this; concurrency is one because
    // the job never overlaps itself and each render holds a lease).
    // Renders left in "rendering" by a crash after their last attempt can't
    // be claimed again: mark them failed so "Render again" works.
    async recoverAbandonedRenders() {
      const now = clock();
      const count = await store.failAbandonedRenders?.(
        now,
        MAX_RENDER_ATTEMPTS,
        {
          code: "RENDER_INTERRUPTED",
          message:
            "The server restarted while the video was being made; use Render again",
          at: now,
          retryable: false,
          step: "rendering",
        },
      );
      return { failed: count || 0 };
    },

    async renderNext() {
      const now = clock();
      const post = await store.claimReelRender(
        now,
        new Date(now.getTime() + RENDER_LEASE_MS),
        MAX_RENDER_ATTEMPTS,
      );
      if (!post) return { rendered: 0 };
      const postId = String(post._id);
      const hash = post.reel.configHash;
      const started = Date.now();
      const profile = PROFILE_IDS.includes(post.reel.render?.profile)
        ? post.reel.render.profile
        : await profileSetting();
      try {
        let config = post.reel.config;
        const slidesMode = config.mode === "slides";
        if (
          !slidesMode &&
          !config.audio?.audioId &&
          !config.music &&
          !(await allowSilent())
        )
          throw new BlogToolError(
            "AUDIO_REQUIRED",
            "Pick audio for this Reel; silent Reels are switched off",
          );
        let audio = null;
        if (config.audio?.audioId) {
          try {
            const record = await audioLibrary.load(config.audio.audioId);
            audio = { buffer: await fetchAudio(record), format: record.format };
          } catch (error) {
            // A slide Reel never waits for audio: without its track it is
            // rendered silent (the note says why).
            if (!slidesMode) throw error;
            log.error?.("Reel: slide audio unavailable:", error?.message);
            config = { ...config, audio: null };
          }
        }
        const comment = `aquakart-reel:${postId}:${hash.slice(0, 16)}`;
        let rendered;
        if (slidesMode) {
          const images = (await getSettings().catch(() => ({})))?.images || {};
          const logoSettings = images.logo || {};
          if (!fetchLogo || !logoSettings.whiteUrl)
            throw new BlogToolError(
              "LOGO_UNAVAILABLE",
              "The Aquakart logo isn't configured for slide Reels",
            );
          const logo = await fetchLogo(logoSettings.whiteUrl);
          const arts = [];
          for (const slide of config.slides)
            arts.push(
              await fetchImage({
                imageUrl: slide.art.url,
                sha256: slide.art.sha256,
              }),
            );
          const composed = await composeSlides({
            slides: config.slides,
            arts,
            logo,
            widthPercent: logoSettings.widthPercent || 16,
            clearSpaceRatio: logoSettings.clearSpaceRatio ?? 0.25,
            finish: false,
            layout: config.layout || "editorial",
          });
          const first = composed[0].layers.logo;
          rendered =
            config.layout === "cinematic"
              ? await renderer.renderCinematicSlides({
                  slides: config.slides.map((slide, i) => {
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
                  transition: config.transition,
                  audio,
                  config,
                  profile,
                  comment,
                })
              : await renderer.renderSlides({
                  slides: config.slides.map((slide, i) => ({
                    plate: composed[i].layers.plate,
                    text: composed[i].layers.text,
                    durationSec: slide.durationSec,
                    motion: slide.motion,
                  })),
                  logo: { data: first.data, x: first.box.x, y: first.box.y },
                  transition: config.transition,
                  audio,
                  config,
                  profile,
                  comment,
                });
        } else {
          const image = await fetchImage(post.media);
          // Editorial artwork (creative v2): only the picture area zooms,
          // and only while the post still shows the artwork it was
          // measured on.
          const area = post.campaign?.motionArea;
          const motionArea =
            area?.mediaId &&
            String(post.media?.mediaId || "") === String(area.mediaId)
              ? { top: area.top, height: area.height }
              : null;
          rendered = await renderer.render({
            image,
            audio,
            config,
            profile,
            motionArea,
            comment,
          });
        }
        let { buffer, summary } = rendered;
        let stored = await storage.uploadVideo(buffer, {
          publicId: `${REEL_FOLDER}/reel_${postId}_${hash.slice(0, 16)}`,
        });
        // Aureon Music: mix the track into the stored silent video. On any
        // failure the silent video stays (or, with silentFallback off, the
        // render fails with the reason).
        let musicRecord;
        let releaseJob = null;
        if (config.music && music) {
          const musicSet = await musicSettings();
          const startedMix = clock();
          const result = await music.mix({
            postId,
            hash,
            post,
            video: {
              url: stored.url,
              sha256: sha256(buffer),
              durationSec: summary.durationSec || config.durationSec,
            },
            music: config.music,
            profile: profileOf(profile),
            waitSec: musicSet.renderWaitSec,
            brandTone: musicSet.brandTone,
          });
          if (result.ok) {
            const mixed = await storage.uploadVideo(result.buffer, {
              publicId: `${REEL_FOLDER}/reel_${postId}_${hash.slice(0, 16)}_m`,
            });
            await storage.destroyVideo(stored.publicId).catch(() => {});
            stored = mixed;
            ({ buffer, summary } = result);
            releaseJob = result.jobId;
            musicRecord = {
              provider: "aureon",
              state: "mixed",
              selection: config.music.selection,
              track: result.track,
              startSec: result.startSec,
              reasons: result.reasons || [],
              strategy: result.strategy || null,
              jobId: result.jobId,
              startedAt: startedMix,
              finishedAt: clock(),
            };
          } else {
            musicRecord = {
              provider: "aureon",
              state: "silent",
              selection: config.music.selection,
              track: result.track || null,
              jobId: result.jobId || null,
              step: result.step,
              code: result.code,
              aureonCode: result.aureonCode || null,
              message: result.message,
              problems: result.problems || [],
              startedAt: startedMix,
              finishedAt: clock(),
            };
            if (!musicSet.silentFallback) {
              await storage.destroyVideo(stored.publicId).catch(() => {});
              throw Object.assign(
                new BlogToolError(
                  "MUSIC_UNAVAILABLE",
                  `No music: ${result.message} (silent fallback is off)`,
                ),
                { retryable: result.retryable === true },
              );
            }
            log.warn?.(
              JSON.stringify({
                event: "social.reel.music",
                postId,
                ok: false,
                code: result.code,
                aureonCode: result.aureonCode || null,
              }),
            );
          }
        }
        const done = await store.updateSocialPost(
          postId,
          { "reel.configHash": hash, "reel.render.status": "rendering" },
          {
            $set: {
              "reel.render.status": "ready",
              "reel.render.finishedAt": clock(),
              "reel.render.lockedUntil": null,
              "reel.render.error": null,
              "reel.render.profile": profile,
              "reel.render.music": musicRecord ?? null,
              "reel.render.validation": {
                profile,
                ok: true,
                problems: [],
                checkedAt: clock(),
                summary,
              },
              "reel.render.video": {
                publicId: stored.publicId,
                url: stored.url,
                bytes: buffer.length,
                durationSec: summary.durationSec,
                width: summary.width,
                height: summary.height,
                fps: summary.fps,
                videoCodec: summary.videoCodec,
                audioCodec: summary.audioCodec,
                audioSampleRate: summary.audioSampleRate,
                audioMaxDb: summary.audioMaxDb ?? null,
                audioMeanDb: summary.audioMeanDb ?? null,
                profile,
                videoProfile: summary.videoProfile ?? null,
                videoLevel: summary.videoLevel ?? null,
                videoBitRate: summary.videoBitRate ?? null,
                maxKeyframeGapSec: summary.maxKeyframeGapSec ?? null,
                audioProfile: summary.audioProfile ?? null,
                audioChannels: summary.audioChannels ?? null,
                audioBitRate: summary.audioBitRate ?? null,
                hasAudio: Boolean(summary.hasAudio),
                sha256: sha256(buffer),
                renderedAt: clock(),
              },
            },
          },
        );
        // The mixed file is stored here: Aureon's copy can go.
        if (releaseJob) await music.release(releaseJob);
        if (!done) {
          // Settings changed while rendering: this video is stale.
          await storage.destroyVideo(stored.publicId).catch(() => {});
          return { rendered: 0, stale: true, postId };
        }
        log.log?.(
          JSON.stringify({
            event: "social.reel.render",
            postId,
            ok: true,
            bytes: buffer.length,
            durationMs: Date.now() - started,
          }),
        );
        return { rendered: 1, postId };
      } catch (caught) {
        const code = caught?.code || "RENDER_FAILED";
        const retry =
          (RETRYABLE_RENDER.has(code) || caught?.retryable === true) &&
          (post.reel.render.attempts || 0) < MAX_RENDER_ATTEMPTS;
        await store
          .updateSocialPost(
            postId,
            { "reel.configHash": hash, "reel.render.status": "rendering" },
            {
              $set: {
                "reel.render.status": retry ? "queued" : "failed",
                "reel.render.lockedUntil": null,
                "reel.render.finishedAt": retry ? null : clock(),
                "reel.render.nextAttemptAt": retry
                  ? new Date(
                      clock().getTime() +
                        renderBackoffMs(post.reel.render.attempts || 1),
                    )
                  : null,
                "reel.render.error": errorRecord(
                  {
                    ...caught,
                    code,
                    message: caught?.message || "Render failed",
                    retryable: retry,
                  },
                  { step: "rendering", at: clock() },
                ),
                ...(code === "RENDER_INVALID" && caught?.details?.problems
                  ? {
                      "reel.render.validation": {
                        profile,
                        ok: false,
                        problems: caught.details.problems.slice(0, 20),
                        checkedAt: clock(),
                        summary: caught.details.summary || null,
                      },
                    }
                  : {}),
              },
            },
          )
          .catch(() => {});
        log.error?.(
          JSON.stringify({
            event: "social.reel.render",
            postId,
            ok: false,
            code,
            retry,
            durationMs: Date.now() - started,
          }),
        );
        return { rendered: 0, failed: 1, postId, code, retry };
      }
    },
  };
};
