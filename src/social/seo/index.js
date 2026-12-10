import {
  extractHashtags,
  keywordsOf,
  normalizeTag,
  rankHashtags,
  topicHashtags,
} from "./hashtags.js";
import { optimizeCaption } from "./captionOptimizer.js";
import { createResearchCache } from "./researchCache.js";

// Social SEO research for one campaign:
//   1. keywords from the topic
//   2. related public posts from authorized Meta APIs only:
//      - Hashtag Search (ig_hashtag_search + top_media), needs Meta's
//        "Instagram Public Content Access" feature; at most 30 unique
//        hashtags per account per 7 days, tracked in the cache
//      - Business Discovery for the competitor usernames in settings
//   3. hashtags ranked by topic relevance, recency, observed engagement,
//      how many related posts use them and location
//   4. the caption with the ranked hashtags (editable in the CRM)
// No scraping and nothing invented: when Meta can't be asked (not set up,
// permission missing, rate limit) it uses earlier verified research for a
// similar topic, else hashtags made from the topic's own words, and says so
// in `source` and `notes`. Research never blocks the campaign.

const PERMISSION_CODES = new Set([10, 200, 190, 3, 100]);
const HASHTAGS_PER_RUN = 4;

const referenceOf = (media, extra) => ({
  kind: extra.kind,
  account: extra.account || null,
  hashtag: extra.hashtag || null,
  permalink: media.permalink || null,
  mediaType: media.media_product_type || media.media_type || null,
  likeCount: Number.isFinite(media.like_count) ? media.like_count : null,
  commentsCount: Number.isFinite(media.comments_count)
    ? media.comments_count
    : null,
  timestamp: media.timestamp ? new Date(media.timestamp) : null,
});

export const createSocialSeo = ({
  graph,
  instagramConfigured = () => true,
  cache = createResearchCache(),
  getSettings = async () => ({}),
  clock = () => new Date(),
  log = console,
}) => {
  const seoSettings = async () => {
    const settings = await getSettings().catch(() => ({}));
    const seo = settings?.social?.seo || {};
    return {
      enabled: seo.enabled !== false,
      maxHashtags: seo.maxHashtags || 12,
      location: seo.location || "",
      competitors: (seo.competitors || []).filter((c) =>
        /^[A-Za-z0-9._]{1,30}$/.test(c.username || ""),
      ),
    };
  };

  const hashtagMedia = async (tag, notes) => {
    const cached = await cache.get(`hm:${tag}`);
    if (cached) return { media: cached.data?.media || [], cached: true };
    const budget = await cache.hashtagBudget();
    if (!budget.tags.has(tag) && budget.left <= 0) {
      notes.push(
        `Meta's weekly hashtag limit is used up; #${tag} not searched`,
      );
      return { media: [], skipped: true };
    }
    const id = await graph.hashtagId(tag);
    await cache.recordHashtagQuery(tag);
    if (!id) return { media: [] };
    const media = await graph.hashtagTopMedia(id, 25);
    await cache.put(`hm:${tag}`, "hashtag_media", { media }, 3);
    return { media };
  };

  const competitorMedia = async (username) => {
    const cached = await cache.get(`bd:${username.toLowerCase()}`);
    if (cached) return cached.data;
    const found = await graph.businessDiscovery(username, 15);
    const data = {
      username: found?.username || username,
      followers: found?.followers_count ?? null,
      media: found?.media?.data || [],
    };
    await cache.put(`bd:${username.toLowerCase()}`, "competitor", data, 2);
    return data;
  };

  return {
    // topic: the campaign topic; caption: current caption. Returns the seo
    // record saved on the post (status, source, hashtags, references,
    // suggestedCaption, notes).
    async research({ topic, caption = "", extraKeywords = [] }) {
      const settings = await seoSettings();
      const keywords = keywordsOf(topic, extraKeywords);
      const notes = [];
      const base = {
        topic: String(topic || "").slice(0, 200),
        keywords,
        researchedAt: clock(),
      };
      if (!settings.enabled)
        return {
          ...base,
          status: "fallback",
          source: "disabled",
          hashtags: [],
          references: [],
          notes: ["Social SEO research is switched off"],
        };

      const observations = [];
      const references = [];
      let liveOk = false;
      let permissionProblem = null;

      if (instagramConfigured() && graph) {
        // Related posts by hashtag.
        const seeds = topicHashtags(topic, {
          location: settings.location,
        }).slice(0, HASHTAGS_PER_RUN);
        for (const tag of seeds) {
          try {
            const { media } = await hashtagMedia(tag, notes);
            if (media.length) liveOk = true;
            for (const item of media) {
              for (const found of extractHashtags(item.caption))
                observations.push({
                  tag: found,
                  likeCount: item.like_count,
                  commentsCount: item.comments_count,
                  timestamp: item.timestamp,
                  source: `#${tag} top posts`,
                });
              if (references.length < 30)
                references.push(
                  referenceOf(item, { kind: "hashtag_top", hashtag: tag }),
                );
            }
          } catch (error) {
            if (
              PERMISSION_CODES.has(Number(error?.details?.graphCode)) ||
              error?.code === "META_REQUEST_REJECTED"
            ) {
              permissionProblem = `Hashtag search isn't available for this account (${String(error.message).slice(0, 120)}). Meta requires the "Instagram Public Content Access" feature.`;
              break;
            }
            notes.push(
              `#${tag}: ${String(error?.message || error).slice(0, 120)}`,
            );
          }
        }
        // Competitors (public business accounts).
        for (const competitor of settings.competitors) {
          try {
            const data = await competitorMedia(competitor.username);
            if (data.media.length) liveOk = true;
            const relevant = data.media.filter((m) => {
              const text = String(m.caption || "").toLowerCase();
              return keywords.some((k) => text.includes(k));
            });
            for (const item of relevant.length
              ? relevant
              : data.media.slice(0, 5)) {
              for (const found of extractHashtags(item.caption))
                observations.push({
                  tag: found,
                  likeCount: item.like_count,
                  commentsCount: item.comments_count,
                  timestamp: item.timestamp,
                  source: `@${data.username}`,
                });
              if (references.length < 40)
                references.push(
                  referenceOf(item, {
                    kind: "competitor",
                    account: data.username,
                  }),
                );
            }
          } catch (error) {
            notes.push(
              `@${competitor.username} (${competitor.name}): ${String(error?.message || error).slice(0, 120)}`,
            );
          }
        }
        if (!settings.competitors.length)
          notes.push(
            "No competitor usernames set (Blog Automation → Settings → Social media); only hashtag research was tried",
          );
      } else {
        notes.push(
          "Instagram isn't connected on the server, so no live research was done",
        );
      }
      if (permissionProblem) notes.push(permissionProblem);

      let hashtags = rankHashtags(observations, {
        keywords,
        location: settings.location,
        now: clock(),
        limit: settings.maxHashtags,
      });
      let source = "meta_api";
      let status = "ready";
      if (!liveOk || !hashtags.length) {
        const previous = await cache
          .similarResearch(keywords)
          .catch(() => null);
        if (previous?.data?.hashtags?.length) {
          hashtags = previous.data.hashtags.slice(0, settings.maxHashtags);
          source = "cache";
          status = "fallback";
          notes.push(
            `Used verified research from ${new Date(previous.fetchedAt).toISOString().slice(0, 10)} for a similar topic`,
          );
        } else {
          hashtags = topicHashtags(topic, { location: settings.location })
            .slice(0, settings.maxHashtags)
            .map((tag) => ({
              tag,
              score: 0,
              posts: 0,
              sources: ["topic words"],
            }));
          source = "topic_suggestions";
          status = "fallback";
          notes.push(
            "These hashtags are suggestions made from the topic's words, not from live Instagram data",
          );
        }
      } else {
        await cache
          .put(
            `rs:${keywords.slice(0, 6).join("-")}`,
            "research",
            { keywords, hashtags },
            30,
          )
          .catch(() => {});
      }
      const { caption: suggestedCaption } = optimizeCaption(caption, hashtags, {
        max: settings.maxHashtags,
      });
      log.log?.(
        JSON.stringify({
          event: "social.seo.research",
          source,
          hashtags: hashtags.length,
          references: references.length,
        }),
      );
      return {
        ...base,
        status,
        source,
        hashtags: hashtags.map((h) => ({ ...h, tag: normalizeTag(h.tag) })),
        references,
        suggestedCaption,
        notes: notes.slice(0, 20),
      };
    },
  };
};
