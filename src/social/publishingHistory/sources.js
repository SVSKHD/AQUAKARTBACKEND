import SocialPost from "../../models/socialPost.js";
import InstagramAsset from "../../models/mcp/instagramAsset.js";
import { McpOAuthClient } from "../../models/mcp/oauth.js";
import { HISTORY_ASSET_STATUSES } from "./record.js";

// Mongo reads behind the publishing history: the social posts and direct
// Instagram uploads already stored. Read-only; no new collection.

export const MAX_RECORDS = 5000;

// Never the YouTube upload session URL, picture prompts or render settings.
const POST_FIELDS = [
  "platforms",
  "title",
  "caption",
  "status",
  "format",
  "media.publicId",
  "media.imageUrl",
  "origin.contentJob",
  "review.auto",
  "publishing.instagram",
  "publishedAt",
  "reel.render.video.publicId",
  "reel.render.video.url",
  "reel.render.video.durationSec",
  "reel.external.sourceSha256",
  "reel.external.category",
  "reel.external.language",
  "reel.external.preBranded",
  "reel.external.variants",
  "publishSchedule",
  "story",
  "threads",
  "threadsOnPublish",
  "youtube.state",
  "youtube.skippedReason",
  "youtube.nextAttemptAt",
  "youtube.meta",
  "youtube.videoId",
  "youtube.url",
  "youtube.privacy",
  "youtube.uploadedAt",
  "youtube.publishedAt",
  "youtube.lastError",
  "youtubeMeta",
  "youtubeOnPublish",
  "seo.topic",
  "cleanup.deleted.publicId",
  "cleanup.finishedAt",
  "campaign.slot",
  "campaign.topic",
  "campaign.blogTitle",
  "campaign.reelMediaId",
  "campaign.reelPermalink",
  "campaign.threadsMediaId",
  "campaign.threadsPermalink",
  "campaign.youtubeVideoId",
  "campaign.youtubeUrl",
  "integration.source",
  "integration.clientId",
  "integration.clientName",
  "createdAt",
  "updatedAt",
].join(" ");

const ASSET_FIELDS =
  "assetId clientId status caption instagramMediaId permalink publishedAt verifiedAt publishAttemptAt mediaType secureUrl deliveryUrl cleanedAt lastError createdAt updatedAt";

// Clients the CRM itself publishes with: their uploads belong to a post.
const OWN_CLIENTS = ["crm", "AQUACRM", "content-automation"];

export const createMongoHistorySources = ({
  Post = SocialPost,
  Asset = InstagramAsset,
  Client = McpOAuthClient,
  limit = MAX_RECORDS,
} = {}) => ({
  // Posts that were published, tried or planned. Drafts and approved posts
  // nobody has sent yet aren't publishing records.
  posts: () =>
    Post.find({
      $or: [
        { status: { $in: ["publishing", "published"] } },
        {
          "publishSchedule.state": {
            $in: ["scheduled", "publishing", "failed"],
          },
        },
        { "publishing.instagram.status": { $in: ["published", "failed"] } },
        { "threads.state": { $exists: true, $nin: [null, "skipped"] } },
        { "youtube.state": { $exists: true, $nin: [null, "skipped"] } },
      ],
    })
      .select(POST_FIELDS)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean(),

  // Published straight to Instagram: assets no social post refers to.
  directAssets: async () => {
    const [assetIds, mediaIds] = await Promise.all([
      Post.distinct("publishing.instagram.assetId"),
      Post.distinct("publishing.instagram.externalId"),
    ]);
    return Asset.find({
      status: { $in: HISTORY_ASSET_STATUSES },
      // A post's Reel video ("reel") is always part of that post's record.
      source: { $ne: "reel" },
      assetId: { $nin: assetIds.filter(Boolean) },
      instagramMediaId: { $nin: mediaIds.filter(Boolean) },
      clientId: { $nin: OWN_CLIENTS },
    })
      .select(ASSET_FIELDS)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
  },

  // Registered MCP clients by id (names only; no tokens live here).
  clients: async (clientIds) => {
    const rows = clientIds.length
      ? await Client.find({ clientId: { $in: clientIds } })
          .select("clientId clientName redirectUris")
          .lean()
      : [];
    return new Map(rows.map((row) => [row.clientId, row]));
  },
});
