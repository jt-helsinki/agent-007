# Railway cannot choose a Docker build target (task H08, docs/operations/railway.md), so this file holds the shared `build` stage and ends in the
# `migrate` stage: Railway builds the LAST stage. KEEP THE `build` STAGE IDENTICAL to infrastructure/docker/web.Dockerfile (scripts/check-compose.sh
# compares them). Build context: the repository root.

FROM node:26.13.1-slim AS build
RUN npm install -g --ignore-scripts pnpm@12.23.0
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/storage/package.json packages/storage/package.json
COPY packages/integrations/package.json packages/integrations/package.json
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm --filter @marketplace/web build

# One-shot migration runner (packages/db): applies the drizzle SQL migrations with the OWNER DATABASE_URL, installs/upgrades
# Graphile Worker's own schema (graphile_worker, owner rights needed), then creates or updates the least-privilege app role and its
# grants on both schemas from APP_DB_PASSWORD (both from the environment; neither is printed). Node strips the types.
FROM build AS migrate
USER node
WORKDIR /repo/packages/db
CMD ["node", "src/migrate.ts", "--ensure-app-role"]
