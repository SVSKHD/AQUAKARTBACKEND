import { blogChannel } from "./blog/index.js";
import { blogBannerChannel } from "./blog/bannerStages.js";
import {
  instagramFestivalChannel,
  instagramSquareChannel,
  instagramStudioChannel,
} from "./instagram/stages.js";

// Content channels by name. blog: new drafts; blog_banner: a banner for an
// existing image-less blog; instagram_square: the slot's banner as an
// Instagram DRAFT for staff approval (nothing posts automatically).
export const CONTENT_CHANNELS = Object.freeze({
  blog: blogChannel,
  blog_banner: blogBannerChannel,
  instagram_square: instagramSquareChannel,
  // One greeting DRAFT per festival in settings.festivals.
  instagram_festival: instagramFestivalChannel,
  // CRM Image studio: Claude concept -> GPT Image photo -> logo -> draft.
  instagram_studio: instagramStudioChannel,
});
