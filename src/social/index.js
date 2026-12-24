import SocialAudio from "../models/socialAudio.js";
import { BlogToolError } from "../services/mcp/errors.js";
import { cloudinaryUploader, mongoStore } from "../services/mcp/store.js";
import { downloadTrustedFile } from "../services/mcp/imageInput.js";
import { publishCrmNotificationSafely } from "../services/crmNotifications.js";
import { writeAudit } from "../services/audit.js";
import {
  AUREON_REF_PATTERN,
  createAudioLibrary,
} from "./reels/audioLibrary.js";
import { createLocalFileStore } from "./audio/localStore.js";
import { createStreamSigner } from "./audio/streamToken.js";
import { createReelRenderer } from "./reels/renderer.js";
import { cloudinaryReelStorage } from "./reels/storage.js";
import { createReelService } from "./reels/reels.js";
import { createReelMusic } from "./reels/music.js";
import { createAureonMusic } from "./audio/aureonMusic.js";
import { createSlideEditor } from "./reels/slideEditor.js";
import { makeFeedPicture } from "./feedPicture.js";
import { createPublishScheduler } from "./publishSchedule.js";
import {
  instagramWanted,
  publishBlockers,
  storyWanted,
  threadsWanted,
  youtubeWanted,
} from "./views.js";
import { revisionOf } from "../services/mcp/socialTools.js";
import { createYoutubePublisher } from "./youtube/publisher.js";
import { youtubeServices } from "./youtube/services.js";
import { parseYoutubeMeta } from "./youtube/metadata.js";
import { createInstagramGraph } from "../services/mcp/instagramGraph.js";
import { createStoryPublisher } from "./storyPublisher.js";
import { createThreadsPublisher } from "./threadsPublisher.js";
import { threadsServices } from "./meta/threadsServices.js";
import { createSocialCleanup } from "./cleanup.js";
import { createSocialSeo } from "./seo/index.js";
import SocialPost from "../models/socialPost.js";

// Production wiring for Reels and scheduled publishing, on top of the
// existing MCP social tools (src/services/mcp) and Cloudinary/MongoDB.
// Two system scheduled jobs drive the background work:
//   social-reel-render        renders queued Reels, one at a time
//   social-scheduled-publish  publishes approved posts whose time has come

export const REEL_RENDER_JOB = "social-reel-render";
// The permanent Audio Library folder inside the container. On the server the
// Jenkins deploy bind-mounts the Aureon data disk here (see Jenkinsfile,
// AUDIO_LIBRARY_HOST_DIR); without that mount the store reports itself
// unavailable and the library keeps using Cloudinary.
export const AUDIO_LIBRARY_ROOT = "/data/aquakart/audio-library";
const apiBase = () =>
  String(process.env.API_BASE_URL || "https://api.aquakart.co.in").replace(
    //+$/,
    "",
  );
export const SCHEDULED_PUBLISH_JOB = "social-scheduled-publish";
export const MEDIA_CLEANUP_JOB = "social-media-cleanup";

const kick = (key) => async (userId) => {
  const { runScheduledJobDefault } = await import("../content/jobActions.js");
  return runScheduledJobDefault(key, userId);
};

const trusted = (url, maxBytes) =>
  downloadTrustedFile(url, {
    trustedHosts: ["res.cloudinary.com"],
    maxBytes,
    timeoutMs: 60000,
  });

// Threads cross-posts: their own messages (the Instagram post is fine
// whatever happens on Threads).
const threadsMessage = ({ type, post, error, permalink }) => {
  const ok = type === "threads_published";
  return {
    ok,
    title: ok ? "Threads post published" : "Threads post failed",
    message: ok
      ? `"${post.title}" is on Threads${permalink ? `: ${permalink}` : ""}.`
      : `"${post.title}" was not posted to Threads (Instagram is fine): ${error?.code || ""} ${error?.message || ""}`.trim(),
  };
};

// YouTube uploads: their own messages too.
const youtubeMessage = ({ type, post, error, url }) => {
  const ok = type === "youtube_published";
  return {
    ok,
    title: ok ? "YouTube Short published" : "YouTube upload failed",
    message: ok
      ? `"${post.title}" is on YouTube${url ? `: ${url}` : ""}.`
      : `"${post.title}" was not uploaded to YouTube (Instagram and Threads are not affected): ${error?.code || ""} ${error?.message || ""}`.trim(),
  };
};

// CRM bell + Discord (the content automation webhook, when set).
const notify = async ({ type, post, error, permalink, url }) => {
  if (type.startsWith("threads_") || type.startsWith("youtube_")) {
    const platform = type.startsWith("youtube_") ? "youtube" : "threads";
    const { ok, title, message } =
      platform === "youtube"
        ? youtubeMessage({ type, post, error, url })
        : threadsMessage({ type, post, error, permalink });
    await publishCrmNotificationSafely({
      type: ok ? "social.published" : "social.publish_failed",
      entityType: "system",
      metadata: { postId: String(post._id), platform },
      title,
      message,
      severity: ok ? "success" : "critical",
      eventKey: `social-${type}-${post._id}`,
    });
    try {
      const [{ createContentAlerts }, { contentSettings }] = await Promise.all([
        import("../content/alerts.js"),
        import("../content/settings.js"),
      ]);
      await createContentAlerts({
        getSecret: (name) => contentSettings.getSecret(name),
        getContentSettings: () => contentSettings.getContentSettings(),
      }).notify(`${ok ? "🧵" : "❌"} ${title}: ${message}`);
    } catch (_error) {
      // Alerts never fail the job.
    }
    return;
  }
  const ok = type === "published" || type === "story_published";
  const story = type.startsWith("story_");
  const kind = post.format === "reel" ? "Reel" : "post";
  const scheduled = post.publishSchedule?.mode === "later";
  const title = story
    ? ok
      ? "Instagram Story published"
      : "Instagram Story failed"
    : ok
      ? `Instagram ${kind} published`
      : `${scheduled ? "Scheduled " : ""}Instagram ${kind} not published`;
  const message = story
    ? ok
      ? `The Story for "${post.title}" is live.`
      : `The Story for "${post.title}" was not published (the Reel is fine): ${error?.code || ""} ${error?.message || ""}`.trim()
    : ok
      ? `"${post.title}" was published${permalink ? `: ${permalink}` : ""}.`
      : `"${post.title}" was not published: ${error?.code || ""} ${error?.message || ""}`.trim();
  await publishCrmNotificationSafely({
    type: ok ? "social.published" : "social.publish_failed",
    entityType: "system",
    metadata: { postId: String(post._id) },
    title,
    message,
    severity: ok ? "success" : "critical",
    eventKey: `social-${type}-${post._id}-${post.publishSchedule?.setAt ? new Date(post.publishSchedule.setAt).getTime() : ""}`,
  });
  try {
    const [{ createContentAlerts }, { contentSettings }] = await Promise.all([
      import("../content/alerts.js"),
      import("../content/settings.js"),
    ]);
    await createContentAlerts({
      getSecret: (name) => contentSettings.getSecret(name),
      getContentSettings: () => contentSettings.getContentSettings(),
    }).notify(`${ok ? "📸" : "❌"} ${title}: ${message}`);
  } catch (_error) {
    // Alerts never fail the job.
  }
};

// Same shape as the MCP services' audit adapter.
const audit = ({ action, adminUserId, resourceType, resourceId, metadata }) =>
  writeAudit({
    req: { user: { _id: adminUserId } },
    action,
    resourceType,
    resourceId,
    metadata,
  });

let services = null;

export const socialServices = async () => {
  if (services) return services;
  const { mcpServices } = await import("../routes/mcp.js");
  const renderer = createReelRenderer();
  const { contentSettings } = await import("../content/settings.js");
  const getSettings = async () => contentSettings.getContentSettings();
  const aureon = createLocalFileStore({
    name: "aureon",
    root: AUDIO_LIBRARY_ROOT,
    refPattern: AUREON_REF_PATTERN,
    requireMount: process.env.NODE_ENV === "production",
  });
  const streamSigner = createStreamSigner({
    secret: () => process.env.JWT_SECRET,
  });
  const audioLibrary = createAudioLibrary({
    renderer,
    audit,
    aureon,
    signer: streamSigner,
    streamUrl: (audioId, { exp, sig }) =>
      `${apiBase()}/v1/social/audio/${audioId}/stream?exp=${exp}&sig=${encodeURIComponent(sig)}`,
    getSettings,
  });
  // Aureon Music REST API: licensed music mixed into finished silent Reels.
  // Key and Cloudflare token stay in the encrypted settings store.
  const aureonMusic = createAureonMusic({
    getSecret: (name) => contentSettings.getSecret(name),
  });
  const reelMusic = createReelMusic({
    client: aureonMusic,
    inspect: (buffer, opts) => renderer.inspect(buffer, opts),
  });
  const reels = createReelService({
    store: mongoStore,
    audioLibrary,
    renderer,
    music: reelMusic,
    aureonConfigured: async () => (await aureonMusic.configured()).configured,
    storage: cloudinaryReelStorage,
    fetchImage: (media) => trusted(media.imageUrl, 25 * 1024 * 1024),
    // The real logo file for slide Reels (Settings → images.logo.whiteUrl).
    fetchLogo: (url) => trusted(url, 5 * 1024 * 1024),
    fetchAudio: (audio) => audioLibrary.readFile(audio),
    kickRender: kick(REEL_RENDER_JOB),
    getSettings,
    audit,
    // 4:5 feed version of 9:16 Reel artwork, stored like any poster
    // (Cloudinary + SHA-256 de-duplication, so a repeat costs nothing).
    makeFeedMedia: async (art) => {
      const source = await trusted(art.imageUrl, 25 * 1024 * 1024);
      const feed = await makeFeedPicture(source);
      const { media } = await mcpServices.blogTools.storeImage(
        {
          buffer: feed.buffer,
          sha256: feed.sha256,
          type: { format: "jpg", mime: "image/jpeg" },
          source: "upload-url",
        },
        { clientId: "content-automation", adminUserId: null },
        { operationId: null, correlationId: null },
      );
      return {
        mediaId: media.mediaId,
        publicId: media.publicId,
        imageUrl: media.secure_url,
        width: media.width || feed.width,
        height: media.height || feed.height,
        format: media.format || "jpg",
        bytes: media.bytes || feed.buffer.length,
        sha256: feed.sha256,
      };
    },
  });
  // A new library track may be what a waiting Reel needs.
  for (const method of ["register", "importFromUrl"]) {
    const original = audioLibrary[method].bind(audioLibrary);
    audioLibrary[method] = async (...args) => {
      const result = await original(...args);
      if (!result.alreadyExists)
        await reels.resumeWaitingForAudio().catch(() => {});
      return result;
    };
  }
  const graph = createInstagramGraph(mcpServices.config.instagram);
  const stories = createStoryPublisher({ store: mongoStore, graph, notify });
  const cleanup = createSocialCleanup({ store: mongoStore, getSettings });
  const threadsSvc = await threadsServices();
  const threads = createThreadsPublisher({
    store: mongoStore,
    graph: threadsSvc.graph,
    auth: threadsSvc.auth,
    notify,
    // A Threads post that is published (or skipped) may be the last thing
    // holding the post's temporary media.
    onDone: (postId) => cleanup.markEligible(postId),
  });
  const youtubeSvc = await youtubeServices();
  const youtube = createYoutubePublisher({
    store: mongoStore,
    api: youtubeSvc.api,
    auth: youtubeSvc.auth,
    notify,
    onDone: (postId) => cleanup.markEligible(postId),
  });
  const queueYoutube = async (post) => {
    if (!post || post.youtube?.state) return;
    await youtube.queue(String(post._id), {
      enabled: youtubeWanted(post),
      reason:
        post.format !== "reel"
          ? "not_a_video"
          : post.youtubeOnPublish === false
            ? "post_tick_off"
            : "not_selected",
    });
  };
  const seo = createSocialSeo({
    graph,
    instagramConfigured: () =>
      Boolean(mcpServices.config.instagram?.configured),
    getSettings,
  });

  // After a post is published (scheduled, Publish now, or the picture
  // post's Publish to Instagram): keep a lightweight campaign history that
  // doesn't depend on Cloudinary URLs, queue the Story when the post's
  // "Also post to the Story" tick says so (null: the setting), queue the
  // Threads cross-post the same way (tick, else social.threads.crossPost),
  // and mark the post for cleanup once every destination is done.
  const afterPublished = async (postId) => {
    const post = await mongoStore.findSocialPost(postId);
    if (!post || post.status !== "published") return;
    const settings = await getSettings().catch(() => ({}));
    let audioSnapshot;
    const audioId = post.reel?.config?.audio?.audioId;
    const mixed =
      post.reel?.render?.music?.state === "mixed"
        ? post.reel.render.music.track
        : null;
    if (mixed?.trackId)
      audioSnapshot = {
        provider: "aureon",
        trackId: mixed.trackId,
        title: mixed.title || "",
        artist: mixed.artist || "",
        licence: mixed.licence?.name || "",
      };
    else if (audioId) {
      const record = await SocialAudio.findById(audioId)
        .lean()
        .catch(() => null);
      if (record)
        audioSnapshot = {
          audioId,
          title: record.title,
          artist: record.artist || "",
          licence: record.licence || "",
        };
    }
    await mongoStore.updateSocialPost(
      postId,
      { status: "published" },
      {
        $set: {
          "campaign.approvedAt": post.review?.at || null,
          "campaign.approvedBy": post.review?.by || null,
          // The Instagram media id is stored as externalId.
          "campaign.reelMediaId":
            post.publishing?.instagram?.externalId || null,
          "campaign.reelPermalink":
            post.publishing?.instagram?.permalink || null,
          ...(audioSnapshot ? { "campaign.audio": audioSnapshot } : {}),
        },
      },
    );
    // The Story is an Instagram Story: none for Threads / YouTube-only posts.
    await stories.queue(postId, {
      enabled: instagramWanted(post) && storyWanted(post, settings),
    });
    // Normally queued when publishing started; a post published another way
    // (Publish to Instagram, recovery) gets it now. Never twice.
    await queueYoutube(post).catch(() => {});
    // Without Instagram, Threads goes only when the post lists it.
    const toThreads = instagramWanted(post)
      ? threadsWanted(post, settings)
      : (post.platforms || []).includes("threads");
    await threads.queue(postId, {
      enabled: toThreads,
      reason:
        post.threadsOnPublish === false ? "post_tick_off" : "cross_post_off",
    });
    await cleanup.markEligible(postId);
  };
  // The "Also post to the Story" tick. Only before the post is published
  // (the Story is queued at that moment). Not content: approval and any
  // schedule stay.
  const setStoryOnPublish = async (postId, enabled) => {
    if (enabled !== true && enabled !== false && enabled !== null)
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "enabled must be true, false or null",
        {
          field: "enabled",
        },
      );
    const post = await mongoStore.findSocialPost(postId);
    if (!post) throw new BlogToolError("SOCIAL_POST_NOT_FOUND", "No such post");
    if (post.status === "published" || post.status === "publishing")
      throw new BlogToolError(
        "ALREADY_PUBLISHED",
        "The post is already published; retry the Story instead",
      );
    const updated = await mongoStore.updateSocialPost(
      postId,
      { status: post.status },
      { $set: { storyOnPublish: enabled } },
    );
    if (!updated)
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed; reload it",
      );
    return updated;
  };

  // The "Also post to Threads" tick (true / false / null = the setting).
  // Only before the post is published. Not content: approval stays.
  const setThreadsOnPublish = async (postId, enabled) => {
    if (enabled !== true && enabled !== false && enabled !== null)
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "enabled must be true, false or null",
        { field: "enabled" },
      );
    const post = await mongoStore.findSocialPost(postId);
    if (!post) throw new BlogToolError("SOCIAL_POST_NOT_FOUND", "No such post");
    if (post.status === "published" || post.status === "publishing")
      throw new BlogToolError(
        "ALREADY_PUBLISHED",
        "The post is already published; use Post to Threads instead",
      );
    const updated = await mongoStore.updateSocialPost(
      postId,
      { status: post.status },
      { $set: { threadsOnPublish: enabled } },
    );
    if (!updated)
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed; reload it",
      );
    return updated;
  };

  // CRM: the YouTube tick and metadata (title, description, tags, category,
  // language, privacy, audience, synthetic content). Only Reels, only before
  // publishing (the upload snapshots them). Not content: approval stays.
  const setYoutubeOptions = async (
    postId,
    { enabled, meta, expectedRevision },
  ) => {
    const post = await mongoStore.findSocialPost(postId);
    if (!post) throw new BlogToolError("SOCIAL_POST_NOT_FOUND", "No such post");
    if (post.format !== "reel")
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "Only a Reel (video) can go to YouTube",
      );
    if (expectedRevision && revisionOf(post) !== String(expectedRevision))
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed; reload it",
      );
    if (post.youtube?.state && post.youtube.state !== "skipped")
      throw new BlogToolError(
        "ALREADY_PUBLISHED",
        "The YouTube upload already started; retry it instead",
      );
    if (
      enabled !== undefined &&
      enabled !== true &&
      enabled !== false &&
      enabled !== null
    )
      throw new BlogToolError(
        "VALIDATION_FAILED",
        "enabled must be true, false or null",
        {
          field: "enabled",
        },
      );
    const patch = parseYoutubeMeta(meta);
    const set = {};
    if (enabled !== undefined) set.youtubeOnPublish = enabled;
    if (patch) set.youtubeMeta = { ...(post.youtubeMeta || {}), ...patch };
    if (!Object.keys(set).length)
      throw new BlogToolError("VALIDATION_FAILED", "Nothing to change");
    const updated = await mongoStore.updateSocialPost(
      postId,
      { status: post.status },
      { $set: set },
    );
    if (!updated)
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed; reload it",
      );
    return updated;
  };

  const scheduler = createPublishScheduler({
    store: mongoStore,
    socialTools: mcpServices.socialTools,
    config: mcpServices.config,
    kickPublish: kick(SCHEDULED_PUBLISH_JOB),
    notify,
    afterPublished,
    onPublishStart: async (postId) =>
      queueYoutube(await mongoStore.findSocialPost(postId)),
    audit,
    getSettings,
  });
  mcpServices.socialTools.setYoutube?.({
    auth: youtubeSvc.auth,
    publisher: youtube,
    threadsStatus: async () => {
      const s = await threadsSvc.auth.status();
      return {
        configured: Boolean(s?.ready ?? s?.configured),
        connected: Boolean(s?.connection?.lastCheckOk),
        username: s?.connection?.username || null,
      };
    },
  });
  // Automatic "publish now" (MCP social:autopublish) starts the job at once.
  mcpServices.socialTools.setPublishKick?.(kick(SCHEDULED_PUBLISH_JOB));

  // Adds the Reel's audio details and what still blocks publishing to
  // post views sent to the CRM.
  const decorate = async (views) => {
    const ids = [
      ...new Set(
        views.map((v) => v?.reel?.config?.audio?.audioId).filter(Boolean),
      ),
    ].filter((id) => /^[a-f0-9]{24}$/i.test(id));
    const audio = ids.length
      ? await SocialAudio.find({ _id: { $in: ids } }).lean()
      : [];
    const presented = await audioLibrary.present(
      audio.filter((a) => a.status === "active"),
    );
    const byId = new Map(presented.map((a) => [a.audioId, a]));
    // Silent Reels are on unless switched off (V3 M1).
    const allowSilentPublish =
      (await getSettings().catch(() => ({})))?.social?.reels
        ?.allowSilentPublish !== false;
    for (const view of views) {
      if (view.reel?.config?.audio?.audioId) {
        const record = byId.get(view.reel.config.audio.audioId);
        view.reel.audio = record
          ? record
          : {
              audioId: view.reel.config.audio.audioId,
              title: "Removed audio",
              missing: true,
            };
      }
      view.publishBlockers = publishBlockers(view, {
        instagramConfigured: Boolean(mcpServices.config.instagram?.configured),
        allowSilentPublish,
      });
    }
    return views;
  };

  // Social SEO for one post: research, save it on the post (the caption is
  // only changed by a person in the CRM).
  const researchPost = async (postId) => {
    const post = await mongoStore.findSocialPost(postId);
    if (!post)
      throw Object.assign(new Error("No social post with that id"), {
        code: "SOCIAL_POST_NOT_FOUND",
      });
    const topic = post.campaign?.topic || post.title;
    let result;
    try {
      result = await seo.research({ topic, caption: post.caption });
    } catch (error) {
      result = {
        status: "failed",
        source: null,
        topic,
        researchedAt: new Date(),
        hashtags: [],
        references: [],
        notes: [],
        error: {
          code: error?.code || "SEO_FAILED",
          message: String(error?.message || error).slice(0, 300),
          at: new Date(),
        },
      };
    }
    return mongoStore.updateSocialPost(postId, {}, { $set: { seo: result } });
  };

  // Slide Reels in the CRM: previews, a new picture for one slide, and
  // the single ⇄ slides switch. Paid photos go through the image service
  // (ledger, budget, daily limit) and are checked by Claude.
  let paidDeps = null;
  const slides = createSlideEditor({
    store: mongoStore,
    reels,
    fetchImage: (media) => trusted(media.imageUrl, 25 * 1024 * 1024),
    fetchLogo: (url) => trusted(url, 5 * 1024 * 1024),
    getSettings,
    upload: (buffer, publicId) =>
      cloudinaryUploader.uploadImage(buffer, { publicId }),
    paid: async () => {
      if (paidDeps) return paidDeps;
      const [{ createClaudeJson }, { createDefaultImageService }] =
        await Promise.all([
          import("../content/providers/claude.js"),
          import("../content/images/index.js"),
        ]);
      const getSecret = (name) => contentSettings.getSecret(name);
      paidDeps = {
        claudeJson: createClaudeJson({ getSecret }),
        imageService: createDefaultImageService({ getSecret, getSettings }),
      };
      return paidDeps;
    },
  });
  // Signed playback link for an Aureon Music preview (the browser can't
  // send the CRM token from an <audio> element; the API key stays here).
  const aureonPreviewUrl = (trackId) => {
    const { exp, sig } = streamSigner.sign(`aureon:${trackId}`);
    return `${apiBase()}/v1/social/audio/aureon/${encodeURIComponent(trackId)}/preview?exp=${exp}&sig=${encodeURIComponent(sig)}`;
  };
  services = {
    audioLibrary,
    aureonMusic,
    aureonPreviewUrl,
    streamSigner,
    getSettings,
    findPost: (id) => mongoStore.findSocialPost(id),
    reels,
    slides,
    scheduler,
    stories,
    threads,
    threadsAuth: threadsSvc.auth,
    cleanup,
    seo,
    researchPost,
    afterPublished,
    setStoryOnPublish,
    setThreadsOnPublish,
    setYoutubeOptions,
    youtube,
    youtubeAuth: youtubeSvc.auth,
    socialTools: mcpServices.socialTools,
    decorate,
  };
  return services;
};

// Scheduled job: render queued Reels one after another for up to ~12 min.
export const runReelRenderJob = async ({ signal } = {}) => {
  const { reels } = await socialServices();
  const started = Date.now();
  const summary = { rendered: 0, failed: 0, stale: 0 };
  summary.interrupted = (await reels.recoverAbandonedRenders()).failed;
  summary.audioPicked = (await reels.resumeWaitingForAudio()).resumed;
  while (!signal?.aborted && Date.now() - started < 12 * 60 * 1000) {
    const result = await reels.renderNext();
    if (result.rendered) summary.rendered += 1;
    else if (result.failed) summary.failed += 1;
    else if (result.stale) summary.stale += 1;
    else break;
  }
  // Finished Reel videos sent through MCP whose processing a restart cut
  // short or that wait for a retry (each is normally processed as soon as
  // its last byte arrives). Only uploads whose file is on this host.
  const { mcpServices } = await import("../routes/mcp.js");
  const imports = mcpServices.reelUploadTools;
  if (imports) {
    summary.imported = 0;
    summary.importFailed = 0;
    while (!signal?.aborted && Date.now() - started < 13 * 60 * 1000) {
      const result = await imports.processNext();
      if (result.processed) summary.imported += 1;
      else if (result.failed) summary.importFailed += 1;
      else if (!result.retry) break;
    }
    summary.importTempRemoved = (await imports.sweepTempFiles()).removed;
  }
  return summary;
};

// Scheduled job: publish due posts.
// Then the Stories of published Reels, then cleanups that are due.
export const runScheduledPublishJob = async () => {
  const {
    scheduler,
    stories,
    threads,
    threadsAuth,
    youtube,
    cleanup,
    socialTools,
    afterPublished,
  } = await socialServices();
  // Direct publishes a restart left half-way: ask Instagram what happened
  // (never publishes) and record it.
  const recovered = { published: 0, notPublished: 0, uncertain: 0 };
  for (const stale of await mongoStore.findStalePublishing(new Date(), 5)) {
    const postId = String(stale._id);
    try {
      const result = await socialTools.recoverStalePublish(postId);
      if (result.state === "published") {
        recovered.published += 1;
        await afterPublished(postId).catch(() => {});
      } else if (result.state === "not_published") recovered.notPublished += 1;
      else if (result.state === "uncertain") recovered.uncertain += 1;
    } catch (error) {
      console.error("Stale publish recovery failed:", postId, error?.message);
    }
  }
  const posts = await scheduler.publishDue({ max: 5 });
  const storySummary = await stories.publishDue({ max: 5 });
  if (storySummary.verified) {
    const done = await SocialPost.find({
      "story.state": "verified",
      $or: [
        { cleanup: { $exists: false } },
        { "cleanup.state": "not_eligible" },
      ],
    })
      .select("_id story")
      .limit(20)
      .lean();
    for (const post of done) {
      await mongoStore
        .updateSocialPost(
          String(post._id),
          {},
          {
            $set: { "campaign.storyMediaId": post.story.mediaId || null },
          },
        )
        .catch(() => {});
      await cleanup.markEligible(String(post._id)).catch(() => {});
    }
  }
  // Threads: the stored token is checked once (e.g. right after a deploy)
  // before anything is posted; then due cross-posts.
  await threadsAuth.verifyIfNeeded().catch(() => {});
  const threadsSummary = await threads.publishDue({ max: 3 });
  // YouTube: its own queue (independent of Instagram and Threads).
  const youtubeSummary = await youtube
    .publishDue({ max: 2 })
    .catch((error) => ({ error: error?.code || "youtube_failed" }));
  const cleanups = await cleanup.runDue({ max: 5 });
  return {
    ...posts,
    recovered,
    stories: storySummary,
    threads: threadsSummary,
    youtube: youtubeSummary,
    cleanup: cleanups,
  };
};

// Blog Automation: an automated Instagram draft becomes a still-image Reel
// (settings.social.reels: length, audio fades) in automatic audio mode: the
// server picks a licensed track from the Audio Library, and with none that
// fits the Reel is silent (V3 M1: it is never turned into a picture post
// automatically; "Post as a picture" stays a person's choice). With silent
// Reels switched off it waits for audio instead. Approval is still required.
export const prepareAutomatedReel = async (
  postId,
  { topic, slot, blogTitle, creative = null, slides = null } = {},
) => {
  const { reels } = await socialServices();
  const { contentSettings } = await import("../content/settings.js");
  const settings = await contentSettings.getContentSettings().catch(() => ({}));
  const reelSettings = settings?.social?.reels || {};
  await mongoStore.updateSocialPost(
    postId,
    {},
    {
      $set: {
        "campaign.topic": String(topic || "").slice(0, 200) || null,
        "campaign.slot": slot || null,
        "campaign.blogTitle": String(blogTitle || "").slice(0, 200) || null,
      },
    },
  );
  let post = await mongoStore.findSocialPost(postId);
  if (!post || post.format === "reel") return { post, unchanged: true };
  // Editorial artwork (creative v2): remember the picture area of the 9:16
  // artwork, so a zoom moves only the picture (headline and logo stay).
  const art = post.reelArtwork?.mediaId ? post.reelArtwork : null;
  const area = creative?.motionArea;
  const height = art?.height || 1920;
  const motion =
    art && area && Number(area.height) > 0
      ? {
          mediaId: String(art.mediaId),
          top: Math.max(0, Number(area.y) || 0) / height,
          height: Math.min(1, Number(area.height) / height),
        }
      : null;
  if (creative?.version) {
    await mongoStore.updateSocialPost(
      postId,
      {},
      {
        $set: {
          "campaign.creativeVersion": Number(creative.version) || null,
          "campaign.composition":
            String(creative.composition || "").slice(0, 40) || null,
          ...(motion ? { "campaign.motionArea": motion } : {}),
        },
      },
    );
    post = await mongoStore.findSocialPost(postId);
  }
  const effect =
    motion && creative.motion === "slow_zoom_in"
      ? "zoom_in"
      : motion && creative.motion === "slow_zoom_out"
        ? "zoom_out"
        : "none";
  const ctx = { auth: { clientId: "content-automation", scopes: [] } };
  // Multi-slide educational Reel: made by the app from the checked slides;
  // renders with or without audio. If the slides are refused the error
  // goes back to the pipeline, which flags the draft for review: a slide
  // Reel never silently becomes a single-picture Reel.
  if (slides?.slides?.length) {
    if (slides.direction)
      await mongoStore.updateSocialPost(
        postId,
        {},
        { $set: { "campaign.slideDirection": slides.direction } },
      );
    return reels.saveReel(
      {
        postId,
        config: {
          mode: "slides",
          slides: slides.slides,
          transition: slides.transition,
          ...(slides.layout ? { layout: slides.layout } : {}),
          background: "blur",
          fadeVideo: false,
          audioMode: "automatic",
          audioFade: reelSettings.audioFade !== false,
        },
      },
      ctx,
    );
  }
  return reels.saveReel(
    {
      postId,
      config: {
        durationSec: reelSettings.durationSec || 10,
        effect,
        background: "blur",
        fadeVideo: false,
        audioMode: "automatic",
        audioFade: reelSettings.audioFade !== false,
      },
    },
    ctx,
  );
};

// Weekly: retry failed cleanups and remove orphaned social media files
// (dry run while Settings → social.cleanup.dryRun is on).
export const runMediaCleanupJob = async () => {
  const { cleanup } = await socialServices();
  return cleanup.reconcile();
};
