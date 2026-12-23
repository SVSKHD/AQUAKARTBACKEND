import { createHash } from "node:crypto";
import sharp from "sharp";
import { BlogToolError } from "../../services/mcp/errors.js";
import { portraitCrop } from "../../content/channels/instagram/slides.js";
import { buildArtPrompt } from "../../content/creative/artPrompt.js";
import {
  SLIDE_FRAME,
  composeSlides,
  normalizeSlides,
  slideCheckRows,
  totalDuration,
} from "../../content/creative/slides.js";
import { checkArtwork } from "../../content/creative/visualCheck.js";

// Slide Reels in the CRM: previews of edited slides (nothing saved), a new
// picture for one slide (a free crop of slide 1's photo, or one paid GPT
// Image photo, checked once), and the switch between the single-picture
// Reel and the slides. Edits, reordering and transitions are saved through
// reels.saveReel (mode "slides"), which re-renders the video and drops the
// approval like any Reel change.

const PREVIEW_WIDTH = 540;
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const plain = (value) => JSON.parse(JSON.stringify(value ?? null));

const notFound = () =>
  new BlogToolError("SOCIAL_POST_NOT_FOUND", "Social post not found");
const noSlides = () =>
  new BlogToolError(
    "SLIDES_NOT_SET",
    "This Reel has no slides; it was made as a single picture",
  );

// The default single-picture Reel when a post never had one.
const SINGLE_DEFAULT = Object.freeze({
  durationSec: 10,
  effect: "none",
  background: "blur",
  fadeVideo: false,
});

export const createSlideEditor = ({
  store,
  reels,
  fetchImage,
  fetchLogo,
  getSettings = async () => ({}),
  // (buffer, publicId) → { secure_url, public_id }
  upload,
  // Lazily: { imageService, claudeJson } (paid photo + its check).
  paid = async () => ({}),
}) => {
  const loadPost = async (postId) => {
    const post = await store.findSocialPost(postId);
    if (!post) throw notFound();
    // Imported videos (MCP) have no slides and are never rendered here.
    if (post.reel?.external?.sourceSha256)
      throw new BlogToolError(
        "REEL_EXTERNAL",
        "This Reel's video was made outside Aquakart; it has no slides to edit",
      );
    return post;
  };
  const logoOf = async () => {
    const logo = (await getSettings().catch(() => ({})))?.images?.logo || {};
    if (!fetchLogo || !logo.whiteUrl)
      throw new BlogToolError(
        "LOGO_UNAVAILABLE",
        "The Aquakart logo isn't configured for slide Reels",
      );
    return {
      buffer: await fetchLogo(logo.whiteUrl),
      widthPercent: logo.widthPercent || 16,
      clearSpaceRatio: logo.clearSpaceRatio ?? 0.25,
    };
  };
  const artOf = (art) => fetchImage({ imageUrl: art.url, sha256: art.sha256 });
  // Saves the slides as the post's Reel (keeps audio and the other settings).
  const saveSlides = (post, { expectedRevision, slides, transition }, ctx) => {
    const config = plain(post.reel?.config) || {};
    return reels.saveReel(
      {
        postId: String(post._id || post.postId),
        expectedRevision,
        config: {
          ...config,
          mode: "slides",
          slides,
          transition: transition ?? config.transition,
          audioMode: post.reel?.audioMode || "automatic",
        },
      },
      ctx,
    );
  };

  return {
    // Unsaved slides as the finished pictures (half size) with their checks.
    async preview({ postId, slides, transition }) {
      const post = await loadPost(postId);
      const set = normalizeSlides({
        slides,
        transition,
        layout: post.reel?.config?.layout,
      });
      const logo = await logoOf();
      const arts = await Promise.all(set.slides.map((s) => artOf(s.art)));
      const composed = await composeSlides({
        slides: set.slides,
        arts,
        logo: logo.buffer,
        widthPercent: logo.widthPercent,
        clearSpaceRatio: logo.clearSpaceRatio,
        layout: set.layout,
      });
      const rows = slideCheckRows(composed);
      const previews = [];
      for (const [i, c] of composed.entries()) {
        const small = await sharp(c.finished.buffer)
          .resize(PREVIEW_WIDTH)
          .jpeg({ quality: 82 })
          .toBuffer();
        const own = rows.filter((r) => r.id.startsWith(`slide_${i + 1}_`));
        previews.push({
          id: set.slides[i].id,
          image: `data:image/jpeg;base64,${small.toString("base64")}`,
          ok: own.every((r) => r.ok),
          checks: own,
        });
      }
      return {
        previews,
        durationSec: totalDuration(set.slides, set.transition),
      };
    },

    // A new picture for one slide:
    //   detail: the close-up of slide 1's photo (free)
    //   reuse:  a wider crop of slide 1's photo (free)
    //   photo:  one paid GPT Image photo (requestId makes a resend free),
    //           checked by Claude; a rejected photo is never used.
    async changeSlideArt(
      { postId, expectedRevision, slideId, source, scene, requestId },
      ctx,
    ) {
      const post = await loadPost(postId);
      const config = post.reel?.config;
      if (post.format !== "reel" || config?.mode !== "slides") throw noSlides();
      const slides = plain(config.slides);
      const index = slides.findIndex((s) => s.id === slideId);
      if (index < 0)
        throw new BlogToolError("VALIDATION_FAILED", "Unknown slide", {
          field: "slideId",
        });
      if (!["detail", "reuse", "photo"].includes(source))
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "source must be detail, reuse or photo",
          { field: "source" },
        );
      if (index === 0 && source !== "photo")
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "Slide 1 is the main photo; it can only get a new photo",
          { field: "source" },
        );
      const hero = slides[0].art;
      let art;
      let check = null;
      if (source !== "photo") {
        const box =
          source === "detail"
            ? hero.check?.detailBox
            : hero.check?.productBox || {
                x: 0.2,
                y: 0.1,
                width: 0.6,
                height: 0.5,
              };
        if (!box)
          throw new BlogToolError(
            "DETAIL_UNKNOWN",
            "Where the close-up sits in slide 1's photo isn't known; use a wider crop or a new photo",
          );
        const crop = await portraitCrop(await artOf(hero), box, {
          min: source === "detail" ? 0.45 : 0.62,
        });
        const hash = sha256(crop);
        const stored = await upload(
          crop,
          `aquakart/content/slide-art/${hash.slice(0, 32)}`,
        );
        art = {
          url: stored.secure_url,
          publicId: stored.public_id,
          sha256: hash,
          width: 1024,
          height: 1536,
          source,
          subject: slides[index].art?.subject || null,
        };
      } else {
        const direction = post.campaign?.slideDirection;
        if (!direction?.subjects?.length)
          throw new BlogToolError(
            "DIRECTION_MISSING",
            "Only slides made by Blog Automation can get a new photo (the creative direction is needed)",
          );
        const id = String(requestId || "");
        if (!/^[A-Za-z0-9_-]{8,80}$/.test(id))
          throw new BlogToolError(
            "VALIDATION_FAILED",
            "requestId (8-80 letters, digits, _ or -) is required for a paid photo",
            { field: "requestId" },
          );
        const sceneText = String(scene || direction.scene || "")
          .replace(/\s+/g, " ")
          .trim();
        if (sceneText.length < 20 || sceneText.length > 700)
          throw new BlogToolError(
            "VALIDATION_FAILED",
            "Describe the photo in 20-700 characters",
            { field: "scene" },
          );
        const { imageService, claudeJson } = await paid();
        if (!imageService || !claudeJson)
          throw new BlogToolError(
            "NOT_CONFIGURED",
            "Image generation isn't available on this server",
          );
        const slideDirection = { ...direction, scene: sceneText, detail: null };
        let photo;
        try {
          photo = await imageService.generate({
            key: `social:${postId}:${slideId}:${id}`,
            jobKey: null,
            purpose: "instagram_slide",
            prompt: buildArtPrompt({
              direction: slideDirection,
              frame: SLIDE_FRAME,
            }),
            size: "1024x1536",
          });
        } catch (error) {
          throw new BlogToolError(
            error?.code || "PHOTO_FAILED",
            `GPT Image: ${String(error?.message || error).slice(0, 200)}`,
            error?.billed ? { billed: error.billed } : undefined,
          );
        }
        const buffer =
          photo.buffer || (await fetchImage({ imageUrl: photo.url }));
        const verdict = await checkArtwork({
          claudeJson,
          buffer,
          topic: post.campaign?.topic || post.title || "",
          headline: slides[index].headline,
          direction: slideDirection,
        });
        check = {
          passed: verdict.passed,
          score: verdict.score,
          failures: verdict.failures,
          warnings: verdict.warnings,
          summary: verdict.summary,
        };
        if (!verdict.passed)
          throw new BlogToolError(
            "SLIDE_PHOTO_REJECTED",
            `The new photo was rejected by the picture check: ${verdict.failures.join(", ")}. It is not used.`,
            { url: photo.url, check },
          );
        art = {
          url: photo.url,
          publicId: null,
          sha256: sha256(buffer),
          width: 1024,
          height: 1536,
          source: "photo",
          subject: slides[index].art?.subject || null,
          imageRequestId: photo.key || null,
          check: {
            passed: true,
            score: verdict.score,
            // Kept clear of the fade when the slide is drawn.
            subjects: verdict.subjects || [],
            ...(index === 0
              ? {
                  productBox: verdict.productBox || null,
                  detailBox: verdict.detailBox || null,
                }
              : {}),
          },
        };
      }
      slides[index] = { ...slides[index], art };
      const saved = await saveSlides(
        post,
        { expectedRevision, slides, transition: plain(config.transition) },
        ctx,
      );
      return { ...saved, art, check };
    },

    // Single picture ⇄ slides. Each keeps its own settings for the way back.
    async switchMode({ postId, expectedRevision, mode }, ctx) {
      const post = await loadPost(postId);
      const current =
        post.reel?.config?.mode === "slides" ? "slides" : "single";
      if (!["single", "slides"].includes(mode))
        throw new BlogToolError(
          "VALIDATION_FAILED",
          "mode must be single or slides",
          { field: "mode" },
        );
      if (post.format === "reel" && current === mode)
        return { post, unchanged: true };
      if (mode === "slides") {
        const saved = post.reel?.slidesConfig;
        if (!saved?.slides?.length) throw noSlides();
        return saveSlides(
          post,
          {
            expectedRevision,
            slides: plain(saved.slides),
            transition: plain(saved.transition),
          },
          ctx,
        );
      }
      const single = plain(post.reel?.singleConfig) || { ...SINGLE_DEFAULT };
      delete single.mode;
      delete single.slides;
      delete single.transition;
      return reels.saveReel(
        {
          postId,
          expectedRevision,
          config: {
            ...single,
            audioMode: post.reel?.audioMode || "automatic",
          },
        },
        ctx,
      );
    },
  };
};
