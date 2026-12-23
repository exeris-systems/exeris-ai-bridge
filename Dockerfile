# The hosted bridge: docs-*, sdk-* and bridge-* over Streamable HTTP.
#
# The image is assembled from the packed npm tarball, so it carries the same
# files as the published package, the vendored data/ included. Nothing is
# compiled or vendored inside Docker. Pack first, then build:
#
#   npm ci && rm -rf out && mkdir out && npm pack --pack-destination out
#   docker build -t exeris-ai-bridge .
#
# Base images are pinned by the digest of their multi-platform index.

FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS build
WORKDIR /app
COPY out/*.tgz /pkg/
COPY package-lock.json /pkg/
# The lockfile pins the production dependencies; npm ci fails when it and the
# tarball's package.json disagree.
RUN set -eu; \
    set -- /pkg/*.tgz; \
    [ "$#" -eq 1 ] || { echo "out/ must hold exactly one tarball" >&2; exit 1; }; \
    tar -xzf "$1" --strip-components=1; \
    [ -f data/manifest.json ] && [ -d data/docs ] || { echo "the tarball carries no vendored data/" >&2; exit 1; }; \
    cp /pkg/package-lock.json .; \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund; \
    rm package-lock.json

FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe
LABEL org.opencontainers.image.source="https://github.com/exeris-systems/exeris-ai-bridge" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /app /app
WORKDIR /app
ENV NODE_ENV=production \
    EXERIS_AI_BRIDGE_TRANSPORT=http \
    EXERIS_AI_BRIDGE_HTTP_HOST=0.0.0.0 \
    EXERIS_AI_BRIDGE_HTTP_PORT=8080
USER 65532:65532
EXPOSE 8080
# Exec form: the image has no shell.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch(`http://127.0.0.1:${process.env.EXERIS_AI_BRIDGE_HTTP_PORT}/healthz`, { signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/nodejs/bin/node", "/app/dist/server.js"]
