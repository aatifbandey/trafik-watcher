# Cloud Run image for apps/web-api. Railway used Nixpacks and needed no Dockerfile;
# Cloud Run needs one (or a buildpack), so this replaces nixpacks.toml for that target.
#
# Build it on amd64. Cloud Run runs amd64, and `docker build` on an Apple silicon Mac
# defaults to arm64 — sharp and onnxruntime-node would install the wrong architecture and
# the container would fail to start. `gcloud run deploy --source .` sidesteps this by
# building on Google's own amd64 workers; a local build needs --platform=linux/amd64.

# ---------------------------------------------------------------------------------------
# Stage 1: build the dashboard.
#
# Its own stage because none of it is needed at runtime — the API serves the static output
# and has no use for React, Vite, or the dashboard's node_modules. Keeping them out of the
# final image is the difference between shipping a 230 KB bundle and shipping the toolchain
# that produced it.
# ---------------------------------------------------------------------------------------
FROM node:22-slim AS dashboard

RUN npm install -g pnpm@11.20.0
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web-dashboard/package.json ./apps/web-dashboard/

# --filter keeps this from installing the API's onnxruntime and sharp, which this stage
# never uses and which are most of the install time.
RUN pnpm install --frozen-lockfile --filter web-dashboard

COPY apps/web-dashboard ./apps/web-dashboard
RUN pnpm --filter web-dashboard build

# ---------------------------------------------------------------------------------------
# Stage 2: the API image.
# ---------------------------------------------------------------------------------------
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
# Copied although this stage never builds the dashboard: pnpm-workspace.yaml lists it as a
# member, and --frozen-lockfile checks the lockfile against the manifests it can see.
COPY apps/web-dashboard/package.json ./apps/web-dashboard/

# onnxruntime-node's postinstall otherwise downloads the GPU build from NuGet and unpacks
# the CUDA and TensorRT execution providers — 241 MB of shared objects that cannot be used
# on a CPU-only Cloud Run service, but are still pulled into every cold start.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip

# devDependencies are required at runtime, not just at build time: the start script runs
# the entrypoint through tsx. So no --prod here, and NODE_ENV is set after the install —
# setting it to production earlier would make pnpm skip tsx and the container would start
# up only to fail on a missing binary.
#
# --filter web-api excludes the dashboard's toolchain, which was already used in stage 1
# and has no part in running the server.
RUN pnpm install --frozen-lockfile --filter web-api

# The YOLO weights live in apps/web-api/models and are resolved relative to the compiled
# module's own URL, so this must land at the same path it has in the repo.
COPY apps/web-api ./apps/web-api

# Just the built output. The API looks for it at this path relative to its own module URL
# and serves it at /dashboard/; if it is absent the API still starts and simply does not
# serve that route.
COPY --from=dashboard /app/apps/web-dashboard/dist ./apps/web-dashboard/dist

ENV NODE_ENV=production

# Cloud Run injects PORT (8080 by default) and the app reads it, binding 0.0.0.0.
# EXPOSE is documentation only; the platform routes by the PORT it sets.
EXPOSE 8080

CMD ["pnpm", "--filter", "web-api", "start"]
