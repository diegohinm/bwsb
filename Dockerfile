# bwsb: ONE image for the API (default CMD) and the workers (compose.yaml and
# docs/DOCKER.md override the command). Release and rollback: docs/RELEASE.md.
#
#   base     Node 22 on Debian 13 (slim) + OpenSSL, shared by the two stages
#            below. Prisma installs the query engine for the OS that runs
#            `prisma generate`, so generating on the runtime's own OS is what
#            makes the client load at runtime (debian-openssl-3.0.x).
#   builder  npm ci → prisma generate → build (tsc + dist/build-info.json),
#            then pruned to the packages the compiled code loads.
#   runtime  dist/ + pruned node_modules. Non-root, no npm/npx/yarn/corepack,
#            no source, no .env (see .dockerignore), no secret in any layer.

FROM node:22-trixie-slim AS base

# `upgrade` pulls in Debian security fixes published after the base image was
# built; Trivy (--ignore-unfixed) fails the image on any fixable HIGH/CRITICAL.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app


FROM base AS builder

# Layers ordered from least to most frequently changed. The dependency layer is
# rebuilt only when package*.json changes, the Prisma client only when the
# schema does; a source edit re-runs the build steps alone.
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

COPY prisma ./prisma
COPY scripts/prisma-generate.mjs ./scripts/
RUN npm run prisma:generate

COPY . .

# Build metadata for scripts/generate-version.mjs → dist/build-info.json
# (GET /version). .git is not in the build context; the defaults mean "not
# provided" and build as MAJOR.MINOR.0-dev. Declared here, after the copies, so
# a new commit only invalidates the build step.
ARG GIT_COMMIT=unknown
ARG APP_VERSION=dev
RUN npm run build

# Runtime dependencies only. prisma (CLI) and typescript sit in "dependencies"
# solely because Render builds with NODE_ENV=production (see render.yaml);
# nothing in dist/ loads them, and with their transitive packages they are
# more than half of node_modules (~170 of ~305 MB). They are dropped from this
# stage's package.json; @prisma/client still lists both as OPTIONAL peers,
# which npm keeps once installed unless peers are omitted, so `--omit=peer`
# removes what is now reachable only through a peer edge (exactly those two
# trees). `npm ls` then fails the build if any remaining package misses a
# dependency it requires, so a future required peer cannot vanish silently.
# The generated client (node_modules/.prisma) and @prisma/client stay.
RUN npm pkg delete dependencies.prisma dependencies.typescript \
    && npm prune --omit=dev --omit=peer --no-audit --no-fund \
    && npm ls --omit=dev --all > /dev/null


FROM base AS runtime

ENV NODE_ENV=production
# The port server.ts listens on (its own default is 4000), pinned so EXPOSE,
# the health check and compose's port mapping agree.
ENV PORT=3000

# The container starts node directly (exec-form CMD below), so the package
# managers bundled with the Node image are unused attack surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*

# Owned by root and read-only for the `node` user that runs the process.
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

USER node

EXPOSE 3000

# Health of the API: GET /health touches no database and no provider per probe
# (the DB check is /health/ready, deliberately not used: a slow database must
# not mark the container unhealthy). It does answer 503 until the boot-time
# schema check has verified the database has every migration this build needs
# (src/lib/schemaGate.ts), so a container ahead of its database never turns
# healthy. Pure liveness is /health/live. The image has no curl/wget; node's
# fetch is the client. Worker containers serve no HTTP: compose.yaml disables
# this check for them.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "dist/server.js"]
