import sharp from "sharp";

// Generated test media for the real-FFmpeg Reel checks (Docker media tests
// and the before/after FFprobe report). Nothing here touches the network,
// Cloudinary, Instagram or any paid service.

// A stereo 16-bit WAV sine tone; amplitude 0 gives digital silence.
export const tone = (seconds, rate = 44100, amplitude = 6000) => {
  const frames = Math.round(seconds * rate);
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i += 1) {
    const value = Math.round(
      Math.sin((2 * Math.PI * 440 * i) / rate) * amplitude,
    );
    data.writeInt16LE(value, i * 4);
    data.writeInt16LE(value, i * 4 + 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
};

// A picture with detail (gradient + shapes) so the encoder has real work.
export const testPicture = (width = 1080, height = 1350) =>
  sharp({
    create: { width, height, channels: 3, background: "#1565c0" },
  })
    .composite([
      {
        input: Buffer.from(
          `<svg width="${width}" height="${height}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0b1b2e"/><stop offset="1" stop-color="#4fc3f7"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${width / 2}" cy="${height / 2}" r="${width / 4}" fill="#ffffff"/><rect x="60" y="60" width="${width / 3}" height="${height / 5}" fill="#ffca28"/></svg>`,
        ),
      },
    ])
    .png()
    .toBuffer();
