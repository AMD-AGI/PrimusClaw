# Copyright Advanced Micro Devices, Inc.
# SPDX-License-Identifier: MIT

# ──────────────────────────────────────────────────────────────────────
# Claw — single image for API / Brain / Hands.
# Selector: entrypoint first arg (api / brain / hands).
#
# Build from the Claw root:
#   docker build -t <REGISTRY>/claw:<TAG> .
# ──────────────────────────────────────────────────────────────────────

# ========== Stage 1: build ==========
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS builder
WORKDIR /app

# ============ Extra CA anchors (opt-in) ============
# Adds private CA certificates to the image trust store, for environments whose
# egress is behind a TLS-intercepting proxy or whose LLM gateway / SaFE / S3
# endpoints are signed by a corporate CA the public trust store does not know.
# The runtime stage copies whatever lands here, which is the supported way to
# reach such an endpoint -- the alternative deployments reach for otherwise is
# tls.insecureSkipVerify, which disables certificate verification for *every*
# outbound connection the image makes.
#
# EMPTY BY DEFAULT, and that default is deliberate. An open-source image must
# not ship one organisation's trust root: every anchor here widens what this
# image will accept from every user of it. Pass your own URLs to opt in:
#
#   docker build --build-arg EXTRA_CA_CERT_URLS="https://host/root.crt https://host/issuing.crt" .
#
# Prefer a content-addressed URL (a commit SHA, a digest) over a branch or a
# mutable path: whoever controls the ref controls what TLS this image trusts.
#
# PEM or DER; DER is converted on the way in. A Windows AD CS PKI publishes
# DER at the CertEnroll URL its own certificates name in their Authority
# Information Access extension, so a PEM-only rule made the documented
# mechanism unusable against the most common enterprise CA there is -- and the
# remaining route is tls.insecureSkipVerify, which is what this block exists to
# avoid. Fetch failures and unparseable files stay fatal rather than silent: a
# build that asked for an anchor and did not get one should not be mistaken for
# a working image.
ARG EXTRA_CA_CERT_URLS=""
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates git openssl unzip \
 && rm -rf /var/lib/apt/lists/* \
 && if [ -n "$EXTRA_CA_CERT_URLS" ]; then \
      i=0; \
      for url in $EXTRA_CA_CERT_URLS; do \
        i=$((i+1)); \
        dst="/usr/local/share/ca-certificates/extra-ca-${i}.crt"; \
        curl -fsSL --retry 2 --max-time 30 -o "$dst.in" "$url" \
          || { echo "error: could not fetch CA certificate: $url" >&2; exit 1; }; \
        if grep -q 'BEGIN CERTIFICATE' "$dst.in"; then \
          openssl x509 -in "$dst.in" -out "$dst" \
            || { echo "error: unparseable PEM certificate: $url" >&2; exit 1; }; \
        else \
          openssl x509 -inform DER -in "$dst.in" -out "$dst" \
            || { echo "error: neither PEM nor DER certificate: $url" >&2; exit 1; }; \
        fi; \
        rm -f "$dst.in"; \
      done; \
      update-ca-certificates; \
      echo "installed $i extra CA anchor(s)."; \
    else \
      echo "no extra CA anchors requested (EXTRA_CA_CERT_URLS empty)."; \
    fi

# Node does not read the system trust store. `update-ca-certificates` above puts
# the anchors where curl, wget and openssl find them, and npm -- which is Node --
# goes on verifying against its own bundled roots, so behind the TLS-intercepting
# proxy this block exists to support, `npm ci` below failed with
# UNABLE_TO_VERIFY_LEAF_SIGNATURE while curl in the same stage succeeded. Running
# after the anchors are installed is not what saves it; this is. `runtime` sets
# the same variable for the same reason.
#
# Harmless with no anchors requested: the path is the distro's own bundle, which
# is what Node would otherwise approximate from its built-in list.
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# Bun is downloaded HERE, in the stage that just installed the EXTRA_CA_CERT_URLS
# anchors, and the compile stage below takes the binary from this stage instead
# of fetching its own. Those anchors exist in exactly two places -- this stage,
# and `runtime`, which copies them -- so a fetch from any other stage has only
# the public trust store to verify against. Behind the TLS-intercepting proxy
# the block above exists to support, that fetch cannot validate the certificate
# the proxy substitutes and the image build dies on
# "curl: (60) SSL certificate problem". `npm ci` below reaches the registry over
# the same intercepted HTTPS, and for it the anchors are not enough on their own
# -- see the NODE_EXTRA_CA_CERTS line above. Keep new downloads in this stage; packages/api/test/dockerfile-ca-anchors.test.ts
# reads the stage graph and fails when one appears anywhere else.
#
# The archive is pinned and its checksum verified rather than piping
# https://bun.sh/install into a shell: that installer is unversioned, so the
# toolchain compiling the shipped Hands binary would otherwise be whatever
# upstream published most recently.
ARG BUN_VERSION=1.3.14
ARG BUN_SHA256=951ee2aee855f08595aeec6225226a298d3fea83a3dcd6465c09cbccdf7e848f
# --retry: GitHub's release downloads answer 504 for minutes during GitHub incidents; curl --retry retries 5xx/timeouts.
RUN curl -fsSL --retry 6 --retry-delay 20 -o /tmp/bun.zip \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
 && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
 && unzip -q /tmp/bun.zip -d /tmp/bun \
 && install -m 0755 /tmp/bun/bun-linux-x64/bun /usr/local/bin/bun \
 && rm -rf /tmp/bun.zip /tmp/bun

# Copy only the manifests first so `npm ci` layer caches on deps.
COPY package.json package-lock.json ./
COPY packages/api/package.json       packages/api/
COPY packages/brain/package.json     packages/brain/
COPY packages/hands/package.json     packages/hands/
COPY packages/protocol/package.json  packages/protocol/
COPY packages/utils/package.json     packages/utils/

RUN npm ci

# Copy source + root tsconfig and build workspaces in dependency order.
# The order below must stay identical to the "workspaces" array in
# package.json: each @claw/* package points "types" at dist/index.d.ts, so a
# package that builds before its dependency cannot resolve it and tsc fails
# with TS2307. This is the second copy of that order -- the root
# `npm run build` is `--workspaces` and walks package.json instead -- and the
# two are compared by claw/scripts/lint-dockerfile-build-order.sh, which runs
# in `make verify-lint` and in the lint workflow.
COPY tsconfig*.json ./
COPY packages/      packages/
RUN npm run build -w packages/utils \
 && npm run build -w packages/protocol \
 && npm run build -w packages/hands \
 && npm run build -w packages/brain \
 && npm run build -w packages/api \
 && npm prune --omit=dev

# ========== Stage 1b: Bun compile (Hands single binary) ==========
# Compiles Hands into a standalone executable — no Node.js or Bun runtime needed.
# Sandbox runs this binary directly from shared storage or via Brain HTTP download.
# Must run BEFORE src cleanup since bun build needs the TS source.
#
# Uses AlmaLinux 8 (glibc 2.28) so the binary runs on older base images like
# sglang/ROCm and PyTorch without relying on an end-of-life build distribution.
FROM almalinux:10-minimal@sha256:61a5d87b6ef31f1db8ac1a6f24fe99bc90e93ecc1234c56a61fc5caf980d8a3b AS bun-builder
WORKDIR /app

# Nothing in this stage touches the network, and that is the point. This base
# has only the public trust store -- the EXTRA_CA_CERT_URLS anchors live in
# `builder` and in `runtime` -- so a download added here is the one step of the
# build a TLS-intercepting proxy breaks. The Bun toolchain therefore arrives as
# a binary from `builder`, which fetched and checksummed it with the anchors
# installed, and every other input below is copied from that stage too.
# Compiling for this stage's own platform needs no network of its own: the base
# used here before (debian:bullseye-slim) carried no ca-certificates package at
# all and built the same --target in CI. Cross-compiling to another --target is
# the documented way to make Bun go and get a second runtime, and would take
# this property with it.
COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun
RUN bun --version
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/tsconfig*.json ./
RUN bun build packages/hands/src/index.ts \
      --compile \
      --target=bun-linux-x64 \
      --outfile=/app/hands-binary \
 && echo "hands-binary size: $(wc -c < /app/hands-binary) bytes" \
 && echo "glibc: $(ldd --version 2>&1 | head -1)" \
 && /app/hands-binary --self-check

# ========== Stage 2: runtime ==========
# node:26-slim (Debian/glibc) — Node.js runs API and Brain processes.
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    WORKSPACE_PATH=/workspace

# perl-base, the libpam packages, libzstd1, zlib1g, glibc and util-linux's are already present; naming them
# makes apt pull the patched builds (perl-base 5.36.0-7+deb12u4, libpam 1.5.2-6+deb12u3 for
# CVE-2025-6020, libzstd1 1.5.4+dfsg2-5+deb12u1 for CVE-2026-124851, zlib1g
# 1:1.2.13.dfsg-1+deb12u1 for CVE-2026-85091, libc6 and libc-bin 2.36-9+deb12u15 for CVE-2026-136270,
# bsdutils, libblkid1, libmount1, libsmartcols1, libuuid1, mount, util-linux and util-linux-extra
# 2.38.1-5+deb12u4 for CVE-2026-53613) even when the base image has not been rebuilt yet. The image scan
# reads no ignore file (.github/scripts/image-scan.sh), so the image has to carry them. Delete the names
# once the pinned base carries them.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates bash curl xz-utils perl-base \
    libpam0g libpam-modules libpam-modules-bin libpam-runtime libzstd1 zlib1g \
    libc6 libc-bin bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 mount util-linux util-linux-extra \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /workspace

# Carry any anchors the builder installed into the runtime trust store. The
# builder installed them for its own network access only, so without this the
# running API/Brain can verify public CAs and nothing else -- which is what
# pushed deployments into disabling Node's TLS verification wholesale. The
# directory is empty unless the build opted in via EXTRA_CA_CERT_URLS, making
# both instructions no-ops in that case rather than a build failure.
COPY --from=builder /usr/local/share/ca-certificates/ /usr/local/share/ca-certificates/
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

COPY --from=builder /app/package.json       ./package.json
COPY --from=builder /app/node_modules       ./node_modules
COPY --from=builder /app/packages           ./packages
# Sources and tests are not shipped. Nor is the base image's global npm (and npx): nothing in this image runs them --
# API, Brain and Hands start with `node` (deploy/entrypoint.sh) and spawn no package manager -- and npm's bundled
# dependencies are what the image scan finds HIGH vulnerabilities in, on Node's release cadence rather than ours
# (.github/scripts/image-scan.sh). The builder stage keeps npm for `npm ci`.
RUN rm -rf packages/*/src packages/*/test packages/*/tsconfig*.json \
      /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Reaper entry-point sanity guard. This image doubles as the workspace-reaper
# CronJob image, which runs `node /app/packages/brain/dist/reaper-entry.js`.
# The brain Deployment never imports that entry, so a compile failure or a
# dropped dist/ file would stay invisible until the CronJob crash-looped on
# "Cannot find module". --self-check exits 0 right after import, without
# opening a NATS connection.
RUN node packages/brain/dist/reaper-entry.js --self-check

# Bun-compiled Hands binary: standalone executable, no runtime dependencies.
# Brain serves it via HTTP for sandboxes without shared storage access.
COPY --from=bun-builder /app/hands-binary   ./hands-binary
RUN /app/hands-binary --self-check

COPY deploy/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# The tag this image is published under, for the assistant's claw_self_status
# (packages/api/src/assistant/self-status.ts reads CLAW_BUILD first). CI passes
# the yyyymmddHHMM tag it pushes (.github/workflows/build.yaml); without it the
# running API reports its build as unknown. Empty by default: deploy/build.sh
# writes packages/api/BUILD instead, which buildOf reads when CLAW_BUILD is
# empty. Declared last so a new tag invalidates no earlier layer.
ARG CLAW_BUILD=""
ENV CLAW_BUILD=${CLAW_BUILD}

# API : 8200   Brain : 8100   Hands : 9100
EXPOSE 8100 8200 9100

# tini handles PID-1 duties (signal forwarding, zombie reap).
# Debian installs tini to /usr/bin/tini (not /sbin/tini like Alpine).
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
CMD ["api"]
