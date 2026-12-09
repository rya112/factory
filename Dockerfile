# syntax=docker/dockerfile:1
# Factory image: API + web interface + worker + migrations (one image, different commands).

ARG NODE_IMAGE=node:24-bookworm-slim

# --- web build ---------------------------------------------------------------
FROM ${NODE_IMAGE} AS web-build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY web web
RUN npm run build --workspace web

# --- server production dependencies -------------------------------------------
FROM ${NODE_IMAGE} AS server-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --workspace server --include-workspace-root=false --no-audit --no-fund

# --- runtime -------------------------------------------------------------------
FROM ${NODE_IMAGE}
# pg_dump must match the server major version (Postgres 18): client from the PGDG repository.
# git: read-only shallow checkouts of the managed repositories, read by the triage (plan 004).
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-18 git \
 && apt-get purge -y curl gnupg && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* \
 # No package manager in the final image.
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

WORKDIR /app
ENV NODE_ENV=production \
    WEB_DIST=/app/web/dist \
    BACKUP_DIR=/backups
COPY --from=server-deps /app/node_modules node_modules
COPY server/package.json server/
COPY server/src server/src
COPY --from=web-build /app/web/dist web/dist
RUN install -d -o node -g node /backups /var/lib/factory/checkouts

USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 CMD ["node", "server/src/healthcheck.ts"]
CMD ["node", "server/src/main.ts"]
