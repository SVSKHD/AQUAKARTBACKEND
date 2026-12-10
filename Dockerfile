FROM node:22-alpine

WORKDIR /usr/src/app

ENV NODE_ENV=production
ENV PORT=5300
ENV NPM_CONFIG_LOGLEVEL=warn

# Fonts for the content-automation blog banners (sharp renders text through
# fontconfig). The font files are bundled in assets/fonts (SIL OFL).
# FFmpeg + FFprobe render and check Instagram Reels (src/social/reels);
# Alpine's ffmpeg includes libx264 and the AAC encoder.
RUN apk add --no-cache fontconfig ffmpeg     && ffmpeg -hide_banner -encoders | grep -q libx264     && ffprobe -version >/dev/null

COPY package*.json ./

# Backend does not need development lifecycle scripts such as Husky
RUN if [ -f package-lock.json ]; then \
      npm ci --omit=dev --ignore-scripts; \
    else \
      npm install --omit=dev --ignore-scripts; \
    fi

RUN npm install --global pm2

COPY . .

RUN mkdir -p /usr/share/fonts/aquakart \
    && cp assets/fonts/*.ttf /usr/share/fonts/aquakart/ \
    && fc-cache -f \
    && fc-list : family | grep -q "Playfair Display" \
    && fc-list : family | grep -q "Inter"

EXPOSE 5300

CMD ["pm2-runtime", "start", "index.js", "--name", "aquakart-backend"]
