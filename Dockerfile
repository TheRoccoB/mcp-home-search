# syntax=docker/dockerfile:1
# The homes MCP server as a container image. Built by scripts/deploy.sh from `git archive <sha>`
# (never from a working tree) for linux/amd64, and run by compose.prod.yml.
#
#   docker build -t homes-app:local .
#   docker run --rm -p 127.0.0.1:8787:8787 homes-app:local    # then: curl http://127.0.0.1:8787/healthz
#
# Three stages: build (all deps, compile TypeScript), deps (production deps only), runtime (Node,
# production deps, compiled code, widget and data assets; runs as a non-root user).

# Node from mise.toml, Debian slim, pinned by digest. Update the tag and the digest together.
ARG NODE_IMAGE=node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
ARG PNPM_VERSION=12.14.0

FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
# pnpm as package.json's packageManager pins it (Node 25 and later ship without corepack).
RUN npm install --global --no-fund --no-audit "pnpm@${PNPM_VERSION}" && pnpm --version
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY . .
# assets/ appears with later packages (town data); make sure it exists so the runtime COPY works.
RUN pnpm build && mkdir -p assets widget public/install

FROM base AS deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --prod

FROM ${NODE_IMAGE} AS runtime
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="mcp-home-search" \
      org.opencontainers.image.source="https://github.com/TheRoccoB/mcp-home-search" \
      org.opencontainers.image.revision="${GIT_SHA}"
ENV NODE_ENV=production \
    GIT_SHA=${GIT_SHA} \
    PORT=8787 \
    BIND_HOST=0.0.0.0 \
    DATA_DIR=/data
# BIND_HOST is the container's own interface. Which host address reaches it is decided where the
# container runs: compose.prod.yml publishes it on the host's 127.0.0.1 only.
WORKDIR /app
# Code and dependencies belong to root and are read-only for the app; only /data is writable.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build /app/widget ./widget
COPY --from=build /app/assets ./assets
# The install page's screenshots (public/install/step-<N>.png); may be empty.
COPY --from=build /app/public ./public
# The synthetic listings served in DATA_MODE=fixtures (the default), read from FIXTURES_DIR's default.
COPY --from=build /app/fixtures/rentcast ./fixtures/rentcast
RUN install -d -m 0700 -o node -g node /data
# The image's own non-root user (uid 1000). compose.prod.yml runs it as the box's app user instead.
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz', { signal: AbortSignal.timeout(4000) }).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
