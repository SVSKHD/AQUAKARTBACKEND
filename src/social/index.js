import SocialAudio from "../models/socialAudio.js";
import { mongoStore } from "../services/mcp/store.js";
import { downloadTrustedFile } from "../services/mcp/imageInput.js";
import { publishCrmNotificationSafely } from "../services/crmNotifications.js";
import { writeAudit } from "../services/audit.js";
import { createAudioLibrary, audioView } from "./reels/audioLibrary.js";
import { createReelRenderer } from "./reels/renderer.js";
import { cloudinaryReelStorage, MAX_AUDIO_BYTES } from "./reels/storage.js";
import { createReelService } from "./reels/reels.js";
import { createPublishScheduler } from "./publishSchedule.js";
import { publishBlockers } from "./views.js";

// Production wiring for Reels and scheduled publishing, on top of the
// existing MCP social tools (src/services/mcp) and Cloudinary/MongoDB.
// Two system scheduled jobs drive the background work:
//   social-reel-render        renders queued Reels, one at a time
//   social-scheduled-publish  publishes approved posts whose time has come

export const REEL_RENDER_JOB = "social-reel-render";
export const SCHEDULED_PUBLISH_JOB = "social-scheduled-publish";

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

// CRM bell + Discord (the content automation webhook, when set).
const notify = async ({ type, post, error, permalink }) => {
  const title =
    type === "published"
      ? `Instagram ${post.format === "reel" ? "Reel" : "post"} published`
      : `Scheduled Instagram post failed`;
  const message =
    type === "published"
      ? `"${post.title}" was published${permalink ? `: ${permalink}` : ""}.`
      : `"${post.title}" was not published: ${error?.code || ""} ${error?.message || ""}`.trim();
  await publishCrmNotificationSafely({
    type: type === "published" ? "social.published" : "social.publish_failed",
    entityType: "system",
    metadata: { postId: String(post._id) },
    title,
    message,
    severity: type === "published" ? "success" : "critical",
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
    }).notify(`${type === "published" ? "📸" : "❌"} ${title}: ${message}`);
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
  const audioLibrary = createAudioLibrary({ renderer, audit });
  const reels = createReelService({
    store: mongoStore,
    audioLibrary,
    renderer,
    storage: cloudinaryReelStorage,
    fetchImage: (media) => trusted(media.imageUrl, 25 * 1024 * 1024),
    fetchAudio: (audio) => trusted(audio.url, MAX_AUDIO_BYTES),
    kickRender: kick(REEL_RENDER_JOB),
    audit,
  });
  const scheduler = createPublishScheduler({
    store: mongoStore,
    socialTools: mcpServices.socialTools,
    config: mcpServices.config,
    kickPublish: kick(SCHEDULED_PUBLISH_JOB),
    notify,
    audit,
  });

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
    const byId = new Map(audio.map((a) => [String(a._id), a]));
    for (const view of views) {
      if (view.reel?.config?.audio?.audioId) {
        const record = byId.get(view.reel.config.audio.audioId);
        view.reel.audio =
          record && record.status === "active"
            ? audioView(record)
            : {
                audioId: view.reel.config.audio.audioId,
                title: "Removed audio",
                missing: true,
              };
      }
      view.publishBlockers = publishBlockers(view, {
        instagramConfigured: Boolean(mcpServices.config.instagram?.configured),
      });
    }
    return views;
  };

  services = {
    audioLibrary,
    reels,
    scheduler,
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
  while (!signal?.aborted && Date.now() - started < 12 * 60 * 1000) {
    const result = await reels.renderNext();
    if (result.rendered) summary.rendered += 1;
    else if (result.failed) summary.failed += 1;
    else if (result.stale) summary.stale += 1;
    else break;
  }
  return summary;
};

// Scheduled job: publish due posts.
export const runScheduledPublishJob = async () => {
  const { scheduler } = await socialServices();
  return scheduler.publishDue({ max: 5 });
};
