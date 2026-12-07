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

export const buildCaptionPrompt = ({
  title,
  shortDescription,
  keyword,
  banner,
}) =>
  `Write the Instagram caption for a square post that shows this banner. The post promotes a helpful AquaKart blog article.

Article title: ${title}
${shortDescription ? `Article summary: ${shortDescription}\n` : ""}${keyword ? `Main keyword: ${keyword}\n` : ""}Banner text: "${banner?.headline || title}"${banner?.subline ? ` / "${banner.subline}"` : ""}

Rules:
- caption: a strong first line (it shows before "more"), then 2-4 short lines with one or two practical tips from the topic, then one call to action such as "Follow @aquakart.co.in for more water tips" or "DM us for a free water test". Plain text, a few line breaks, at most 3 emoji.
- No links or URLs (Instagram captions can't link). No prices, offers or claims you can't support.
- End with 5-10 relevant hashtags on the last line (e.g. #WaterPurifier #ROWater #Hyderabad #AquaKart), no more than 10.
- altText: describe the banner image for screen readers in one sentence.`;
