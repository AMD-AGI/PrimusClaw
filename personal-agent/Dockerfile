# Copyright Advanced Micro Devices, Inc.
# SPDX-License-Identifier: MIT

# The personal agent's worker on Microsoft Teams, as an image: the npm packages built and checked exactly as a release
# publishes them (npm run build, npm run check-pack), the worker's three installed from those tarballs into /app, and
# run as an unprivileged user. The worker reads its configuration from the environment (personal-agent/README.md); its
# store defaults to /data/state.db, so mount a volume writable by uid 65534 at /data.
#
# Build from the repository root (core compiles the Claw wire contract in from claw/packages/protocol):
#
#   docker build -f personal-agent/Dockerfile -t personal-agent-teams .
#
# Both stages name the base image literally, pinned by digest, and it is the one claw/Dockerfile runs on (Node.js 26 on
# Debian bookworm, slim): the base image scan (security.yml) reads the FROM lines and scans the final stage's image. To
# pull it through a mirror, configure the builder's registry mirrors.

# ========== Build and check the packages ==========
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS build
WORKDIR /src/personal-agent

# The dependencies first, so a source change reuses this layer.
COPY personal-agent/package.json personal-agent/package-lock.json ./
COPY personal-agent/packages/core/package.json packages/core/
COPY personal-agent/packages/runtime/package.json packages/runtime/
COPY personal-agent/packages/teams/package.json packages/teams/
COPY personal-agent/packages/teams-ingress/package.json packages/teams-ingress/
RUN npm ci --ignore-scripts --no-audit --no-fund

# What the build reads, and nothing else (no tests, fixtures or local node_modules).
COPY LICENSE /src/LICENSE
COPY claw/tsconfig.base.json /src/claw/tsconfig.base.json
COPY claw/packages/protocol/package.json /src/claw/packages/protocol/package.json
COPY claw/packages/protocol/src /src/claw/packages/protocol/src
COPY personal-agent/tsconfig.json ./
COPY personal-agent/scripts scripts
COPY personal-agent/packages/core/tsconfig.build.json packages/core/
COPY personal-agent/packages/core/src packages/core/src
COPY personal-agent/packages/runtime/tsconfig.build.json packages/runtime/
COPY personal-agent/packages/runtime/src packages/runtime/src
COPY personal-agent/packages/teams/tsconfig.build.json packages/teams/
COPY personal-agent/packages/teams/src packages/teams/src
COPY personal-agent/packages/teams-ingress/tsconfig.build.json packages/teams-ingress/
COPY personal-agent/packages/teams-ingress/src packages/teams-ingress/src

RUN npm run build && npm run check-pack -- --out /packages

# The image installs the worker's three checked tarballs, as any user of the packages would: production dependencies
# only. The fourth, the Teams ingress, runs as an Azure Function, not in this image.
WORKDIR /app
RUN version="$(node -p 'require("/src/personal-agent/packages/teams/package.json").version')" \
 && printf '{"name":"personal-agent-image","private":true,"type":"module"}\n' > package.json \
 && npm install --omit=dev --ignore-scripts --no-audit --no-fund \
      "/packages/primusclaw-personal-agent-$version.tgz" \
      "/packages/primusclaw-personal-agent-runtime-$version.tgz" \
      "/packages/primusclaw-personal-agent-teams-$version.tgz"

# ========== Runtime ==========
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
ENV NODE_ENV=production
WORKDIR /app
# The libpam packages, libzstd1, zlib1g, glibc and util-linux's are already present; naming them makes apt pull the
# patched builds (libpam 1.5.2-6+deb12u3 for CVE-2025-6020, libzstd1 1.5.4+dfsg2-5+deb12u1 for CVE-2026-124851, zlib1g
# 1:1.2.13.dfsg-1+deb12u1 for CVE-2026-85091, libc6 and libc-bin 2.36-9+deb12u15 for CVE-2026-136270, bsdutils,
# libblkid1, libmount1, libsmartcols1, libuuid1, mount, util-linux and util-linux-extra 2.38.1-5+deb12u4 for
# CVE-2026-53613) even when the base image has not been rebuilt yet. The image scan reads no ignore file
# (.github/scripts/image-scan.sh), so the image has to carry them. Delete the names once the pinned base carries them.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    libpam0g libpam-modules libpam-modules-bin libpam-runtime libzstd1 zlib1g \
    libc6 libc-bin bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 mount util-linux util-linux-extra \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /app /app
# The base image's global npm (and npx) go: the worker is started with `node` and spawns no package manager, and
# npm's bundled dependencies are what the image scan finds HIGH vulnerabilities in (.github/scripts/image-scan.sh).
# The build stage keeps npm.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
 && mkdir -p /data && chown 65534:65534 /data
USER 65534:65534
# The worker's endpoint (PORT) and /metrics (METRICS_PORT), at their defaults.
EXPOSE 8080 9090
CMD ["node", "/app/node_modules/@primusclaw/personal-agent-teams/dist/main.js"]
