import { blogChannel } from "./blog/index.js";
import { blogBannerChannel } from "./blog/bannerStages.js";

// Content channels by name. blog: new drafts; blog_banner: a banner for an
// existing image-less draft. Instagram is paused.
export const CONTENT_CHANNELS = Object.freeze({
  blog: blogChannel,
  blog_banner: blogBannerChannel,
});
