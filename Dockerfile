# Cloud Run image for apps/web-api. Railway used Nixpacks and needed no Dockerfile;
# Cloud Run needs one (or a buildpack), so this replaces nixpacks.toml for that target.
#
# Build it on amd64. Cloud Run runs amd64, and `docker build` on an Apple silicon Mac
# defaults to arm64 — sharp and onnxruntime-node would install the wrong architecture and
# the container would fail to start. `gcloud run deploy --source .` sidesteps this by
# building on Google's own amd64 workers; a local build needs --platform=linux/amd64.

FROM node:22-slim

# Corepack is deliberately not used: its pnpm bootstrap has broken on several build
# images, and installing pnpm directly is one fewer moving part.
RUN npm install -g pnpm@11.20.0

WORKDIR /app

# Manifests before source. onnxruntime-node and sharp are most of this image's build
# time, and this way editing a .ts file reuses that layer instead of reinstalling them.
# apps/mobile is not a workspace member, so it is never installed here.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web-api/package.json ./apps/web-api/

# onnxruntime-node's postinstall otherwise downloads the GPU build from NuGet and unpacks
# the CUDA and TensorRT execution providers — 241 MB of shared objects that cannot be used
# on a CPU-only Cloud Run service, but are still pulled into every cold start.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip

# devDependencies are required at runtime, not just at build time: the start script runs
# the entrypoint through tsx. So no --prod here, and NODE_ENV is set after the install —
# setting it to production earlier would make pnpm skip tsx and the container would start
# up only to fail on a missing binary.
RUN pnpm install --frozen-lockfile

# The YOLO weights live in apps/web-api/models and are resolved relative to the compiled
# module's own URL, so this must land at the same path it has in the repo.
COPY apps/web-api ./apps/web-api

ENV NODE_ENV=production

# Cloud Run injects PORT (8080 by default) and the app reads it, binding 0.0.0.0.
# EXPOSE is documentation only; the platform routes by the PORT it sets.
EXPOSE 8080

CMD ["pnpm", "--filter", "web-api", "start"]
