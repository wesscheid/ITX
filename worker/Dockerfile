# ITX worker image (TrigKey / Render / any Docker host).
# Same server.js as Vercel, but a real long-lived process: no 60s cap, no
# read-only filesystem, yt-dlp + ffmpeg baked in at build time (nothing is
# downloaded at startup). Node 20+, Debian slim.
FROM node:20-slim

ENV NODE_ENV=production \
    PORT=10000 \
    ITX_WORKER_MODE=true

# ffmpeg (for yt-dlp remux/merge) + curl/unzip (yt-dlp + Deno install).
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates ffmpeg unzip \
 && rm -rf /var/lib/apt/lists/*

# Deno: yt-dlp's JS runtime (needed for the YouTube fallback path).
ENV DENO_INSTALL=/usr/local/deno
RUN curl -fsSL https://deno.land/install.sh | sh \
 && ln -s /usr/local/deno/bin/deno /usr/local/bin/deno

# yt-dlp, baked in. Pin with --build-arg YTDLP_VERSION=2025.12.01 (a release
# tag) for reproducible builds; default "latest" tracks upstream.
ARG YTDLP_VERSION=latest
RUN mkdir -p /app/server/bin \
 && if [ "$YTDLP_VERSION" = "latest" ]; then \
      curl -fL --retry 3 https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /app/server/bin/yt-dlp; \
    else \
      curl -fL --retry 3 https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp_linux -o /app/server/bin/yt-dlp; \
    fi \
 && chmod 755 /app/server/bin/yt-dlp \
 && /app/server/bin/yt-dlp --version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# server/package.json scopes server/ as CommonJS (root package.json is
# "type": "module"); without it node treats server.js as ESM and require fails.
COPY server/server.js server/package.json server/

EXPOSE 10000
CMD ["node", "server/server.js"]
