import { z } from "zod";

// Caption for the Instagram square banner made from a slot's blog.

const text = (min, max) => z.string().trim().min(min).max(max);

export const INSTAGRAM_SYSTEM_PROMPT = [
  "You write Instagram captions for AquaKart (@aquakart.co.in), an Indian",
  "store selling water purifiers (RO, UV, UF), water softeners, filters,",
  "spares and installation/maintenance services, based in Hyderabad.",
  "Captions are friendly, clear and useful for Indian households. Never",
  "invent prices, offers, discounts, statistics, certifications, awards,",
  "testimonials or health claims, and never promise results.",
].join(" ");

export const captionSchema = z.object({
  caption: text(80, 1800),
  altText: text(20, 300),
});

// With a Gemini photo: Claude also describes the photo to make.
export const photoCaptionSchema = captionSchema.extend({
  scene: text(40, 400),
});

const SCENE_RULES = (
  recentScenes,
) => `- scene: describe ONE photo-realistic photograph for this post in 1-3 sentences: who and what is in it, where (an Indian home, kitchen, balcony, shop or neighbourhood), the light and the mood. Show real situations (a family filling a glass from a wall-mounted RO purifier, a technician servicing a filter, limescale on a tap…). No text, signs, logos or brand names in the scene. Do not show deities or religious figures.
- The scene must be clearly different from these recent ones (different place, people, objects and angle):
${recentScenes.length ? recentScenes.map((s) => `  * ${s}`).join("\n") : "  (none yet)"}`;

export const buildCaptionPrompt = ({
  title,
  shortDescription,
  keyword,
  banner,
  photo = false,
  recentScenes = [],
}) =>
  `Write the Instagram caption for a square post that shows this banner. The post promotes a helpful AquaKart blog article.

Article title: ${title}
${shortDescription ? `Article summary: ${shortDescription}\n` : ""}${keyword ? `Main keyword: ${keyword}\n` : ""}Banner text: "${banner?.headline || title}"${banner?.subline ? ` / "${banner.subline}"` : ""}

Rules:
- caption: a strong first line (it shows before "more"), then 2-4 short lines with one or two practical tips from the topic, then one call to action such as "Follow @aquakart.co.in for more water tips" or "DM us for a free water test". Plain text, a few line breaks, at most 3 emoji.
- No links or URLs (Instagram captions can't link). No prices, offers or claims you can't support.
- End with 5-10 relevant hashtags on the last line (e.g. #WaterPurifier #ROWater #Hyderabad #AquaKart), no more than 10.
- altText: describe the ${photo ? "photo with its headline" : "banner image"} for screen readers in one sentence.
${photo ? SCENE_RULES(recentScenes) : ""}`;

// Festival greeting posts.
export const FESTIVAL_SYSTEM_PROMPT = [
  INSTAGRAM_SYSTEM_PROMPT,
  "For festivals you write warm, respectful greetings that suit all",
  "communities in India. You never mock or misrepresent customs, never show",
  "deities or religious figures, and never turn a greeting into a sales",
  "pitch.",
].join(" ");

export const festivalSchema = z.object({
  eyebrow: text(3, 32),
  headline: text(4, 44),
  subline: text(10, 90),
  scene: text(40, 400),
  caption: text(60, 1200),
  altText: text(20, 300),
});

export const buildFestivalPrompt = ({
  festival,
  year,
  recentScenes = [],
  pastGreetings = [],
}) =>
  `Write AquaKart's Instagram greeting post for ${festival.name} (${festival.date}).
${festival.note ? `About it: ${festival.note}\n` : ""}
Return:
- eyebrow: a short line above the headline, e.g. "Festival greetings" or "AquaKart wishes you".
- headline: the greeting itself, e.g. "Happy ${festival.name}" (at most 44 characters).
- subline: one warm line, optionally with a gentle water/health touch (e.g. "Pure water, happy homes"), no offers or prices.
- caption: 2-4 short lines of greeting, at most 3 emoji, then 5-8 hashtags on the last line (#Happy${festival.name.replace(/[^A-Za-z0-9]/g, "")} #AquaKart #Hyderabad …). No links, prices, offers or claims.
- altText: one sentence describing the photo and its greeting for screen readers.
- scene: ONE photo-realistic photograph that captures ${festival.name} in an Indian home or neighbourhood (typical decorations, lamps, colours, food, family moments of this festival). Where it fits naturally, a clean water element (a glass of water, a wall-mounted water purifier in the background), never forced. No text, signs, logos or brand names. No deities or religious figures.
- The scene must be clearly different from these recent ones:
${recentScenes.length ? recentScenes.map((s) => `  * ${s}`).join("\n") : "  (none yet)"}
${pastGreetings.length ? `- Don't repeat these earlier greeting lines:\n${pastGreetings.map((s) => `  * ${s}`).join("\n")}\n` : ""}This post is for ${year}.`;

// Image studio (CRM "Generate"): staff give a topic or a blog; Claude
// writes the whole concept (headline, scene, caption) and GPT Image makes
// the photo from that same scene.
// Studio scenes often name several products the team asked for (e.g. a
// softener and a sand filter), so they get more room than festival scenes:
// Claude is asked for at most STUDIO_SCENE_TARGET characters and validation
// allows STUDIO_SCENE_MAX, so a slightly long answer no longer fails the
// whole step (the GPT Image prompt allows 32,000 characters).
export const STUDIO_SCENE_TARGET = 700;
export const STUDIO_SCENE_MAX = 1200;
export const studioSchema = festivalSchema.extend({
  scene: text(40, STUDIO_SCENE_MAX),
});

export const buildStudioPrompt = ({
  topic,
  blog = null,
  note = null,
  recentScenes = [],
}) =>
  `Create the concept for one AquaKart Instagram post (a square photo with a short headline and the AquaKart logo on top).

Topic: ${topic}
${blog?.title && blog.title !== topic ? `Based on the blog article: ${blog.title}\n` : ""}${blog?.shortDescription ? `Article summary: ${blog.shortDescription}\n` : ""}${note ? `What the team wants: ${note}\n` : ""}
Return:
- eyebrow: a short line above the headline (at most 32 characters), e.g. "Water tip" or "Did you know?".
- headline: the main message (at most 44 characters), clear at a glance.
- subline: one supporting line (at most 90 characters). No prices, offers or claims you can't support.
- scene: ONE photo-realistic photograph that shows this topic, in 2-4 sentences and at most ${STUDIO_SCENE_TARGET} characters: who and what is in it, where (an Indian home, kitchen, balcony, shop or neighbourhood), the light and the mood. Show a real situation that fits the headline. No text, signs, logos or brand names in the scene. Do not show deities or religious figures. Keep the top-left corner and the bottom third calm (the logo and headline go there).${note ? " If the team names products or objects to show, include every one of them, each clearly visible and recognisable (describe its shape and where it stands), not hidden or cut off." : ""}
- caption: a strong first line, then 2-4 short lines with one or two practical points from the topic, then one call to action such as "Follow @aquakart.co.in for more water tips" or "DM us for a free water test". At most 3 emoji. No links. End with 5-10 relevant hashtags on the last line.
- altText: one sentence describing the photo and its headline for screen readers.
- The scene must be clearly different from these recent ones:
${recentScenes.length ? recentScenes.map((s) => `  * ${s}`).join("\n") : "  (none yet)"}`;
