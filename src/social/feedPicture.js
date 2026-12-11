import { createHash } from "node:crypto";
import sharp from "sharp";
import { isReelArtwork } from "../services/mcp/socialTools.js";

export { isReelArtwork };

// A feed picture (4:5, 1080x1350) from 9:16 Reel artwork, for posts that go
// out as a picture instead of a Reel (no audio, or staff chose a picture).
// The whole artwork, logo and text included, is scaled to fit and centred on
// a blurred, slightly darkened copy of itself, like the Reel renderer's
// "blur" background. Nothing is cropped and the logo is never redrawn.

export const FEED_SIZE = Object.freeze({ width: 1080, height: 1350 });

export const makeFeedPicture = async (buffer) => {
  const { width: W, height: H } = FEED_SIZE;
  const background = await sharp(buffer)
    .resize(W, H, { fit: "cover" })
    .blur(40)
    .modulate({ brightness: 0.7 })
    .toBuffer();
  const art = await sharp(buffer)
    .resize(W, H, { fit: "inside" })
    .toBuffer({ resolveWithObject: true });
  const output = await sharp(background)
    .composite([
      {
        input: art.data,
        left: Math.round((W - art.info.width) / 2),
        top: Math.round((H - art.info.height) / 2),
      },
    ])
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
  return {
    buffer: output,
    sha256: createHash("sha256").update(output).digest("hex"),
    width: W,
    height: H,
  };
};
