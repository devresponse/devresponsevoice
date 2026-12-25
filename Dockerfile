# syntax=docker/dockerfile:1.7
#
# One image for every role (design 4.4, 7.7, 20.5 F1). The role is chosen at run time:
#   docker run -e ROLE=edge|runner|parser|chat -p 8080:8080 <image>
# The runtime is chosen at build time: Bun by default, Node 24 as the coded fallback (design 5, 7.1):
#   docker build .                          (Bun)
#   docker build --build-arg RUNTIME=node . (Node 24, same code, no build step)
# Pull requests build with INSTALL_FLAGS="" because agents don't commit lock-file changes
# (AGENTS.md rule 6), so a branch's lock can be stale. The install uses --omit=dev, which builds
# from a stale lock; Bun's --production would freeze the lock and refuse it. Release builds from
# main keep the default, the frozen lock file the merge bot keeps.

ARG BUN_VERSION=1.4.4
ARG NODE_VERSION=24.23.0
ARG RUNTIME=bun

# English and French OCR data for the parser (design 7.7), pinned by checksum: tesseract.js's
# 4.0.0_best_int models from @tesseract.js-data/eng and /fra 1.0.0.
FROM busybox:1.37 AS ocr-data
ADD --checksum=sha256:c9bddf2e2f0a214ac7918f3f4a3caf45e09ce8674fe26662ae7787ac8927f7bb \
    https://registry.npmjs.org/@tesseract.js-data/eng/-/eng-1.0.0.tgz /tmp/eng.tgz
ADD --checksum=sha256:ffcef66c64e763499d56ea3f8d7470215390b7c3ab8f33df19a2ab0f2d88c0e5 \
    https://registry.npmjs.org/@tesseract.js-data/fra/-/fra-1.0.0.tgz /tmp/fra.tgz
RUN mkdir -p /ocr /tmp/x \
 && for lang in eng fra; do \
      tar -xzf /tmp/$lang.tgz -C /tmp/x "package/4.0.0_best_int/$lang.traineddata.gz" \
      && mv "/tmp/x/package/4.0.0_best_int/$lang.traineddata.gz" /ocr/; \
    done \
 && echo "45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91  /ocr/eng.traineddata.gz" | sha256sum -c - \
 && echo "d611139672b3752c7097e671e4a1d9209dfd37f2aeb081ef6487fba3351e9255  /ocr/fra.traineddata.gz" | sha256sum -c -

# Production dependencies for every workspace package, installed once with Bun for both runtimes.
FROM oven/bun:${BUN_VERSION}-slim AS install
ARG INSTALL_FLAGS=--frozen-lockfile
WORKDIR /app
COPY . .
RUN bun install --omit=dev ${INSTALL_FLAGS}
# The text chat's browser files (design 21.2), which the server reads from packages/chat-widget/dist.
RUN bun packages/chat-widget/tools/build.ts

# Both runtimes read the same time zone data, IANA tz 2026e (toolchain/ci/README.md "Time zone data"):
# Bun's built-in data would put calls to British Columbia, Alberta, Manitoba and the Northwest
# Territories an hour off from November 2026.
FROM oven/bun:${BUN_VERSION}-slim AS runtime-bun
WORKDIR /app
ENV NODE_ENV=production PORT=8080 OCR_DATA_DIR=/opt/ocr ICU_TIMEZONE_FILES_DIR=/opt/icu-tz
# Debian's security updates, which a base image gets only when it is rebuilt: the image scan fails on
# a fixable high or critical vulnerability (toolchain/ci/README.md, "Security checks"). Within a
# Debian release these are fixes only. Error-Mode=any fails the build when the lists can't be
# fetched, which apt otherwise only warns about, so no image is built without the updates
# unnoticed. The package lists are removed again.
RUN apt-get update -o APT::Update::Error-Mode=any \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
 && rm -rf /var/lib/apt/lists/*
COPY --from=ocr-data /ocr /opt/ocr
COPY toolchain/ci/tz /opt/icu-tz
COPY --from=install /app /app
# The build's version, which the service logs at start and the operator's health shows for each copy
# (core VOICE_VERSION). CI builds with the commit; a local build says `dev`.
ARG VOICE_VERSION=dev
ENV VOICE_VERSION=${VOICE_VERSION}
USER bun
EXPOSE 8080
CMD ["bun", "apps/server/src/main.ts"]

FROM node:${NODE_VERSION}-slim AS runtime-node
WORKDIR /app
ENV NODE_ENV=production PORT=8080 OCR_DATA_DIR=/opt/ocr ICU_TIMEZONE_FILES_DIR=/opt/icu-tz
# Debian's security updates, as in the Bun image above.
RUN apt-get update -o APT::Update::Error-Mode=any \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
 && rm -rf /var/lib/apt/lists/*
# The base image's package managers: the server never runs them, and their own libraries (npm's
# tar, for one) carry vulnerabilities the image scan finds. Without them nothing in the image can
# install a package. As in DevResponse Kit's image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
COPY --from=ocr-data /ocr /opt/ocr
COPY toolchain/ci/tz /opt/icu-tz
COPY --from=install /app /app
# The build's version, which the service logs at start and the operator's health shows for each copy
# (core VOICE_VERSION). CI builds with the commit; a local build says `dev`.
ARG VOICE_VERSION=dev
ENV VOICE_VERSION=${VOICE_VERSION}
USER node
EXPOSE 8080
CMD ["node", "apps/server/src/main.ts"]

FROM runtime-${RUNTIME}
