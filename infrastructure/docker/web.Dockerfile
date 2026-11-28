# Web image (TanStack Start / Nitro) plus the one-shot migration target and the worker target.
# Build context: the repository root. Targets: web, migrate, worker.
# Node 26 ships without corepack, so pnpm is installed with npm at the version in package.json.

FROM node:26.13.1-slim AS build
RUN npm install -g --ignore-scripts pnpm@12.23.0
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/storage/package.json packages/storage/package.json
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm --filter @marketplace/web build

# One-shot migration runner (packages/db): applies the SQL migrations with the OWNER DATABASE_URL, then creates or updates
# the least-privilege app role from APP_DB_PASSWORD (both from the environment; neither is printed). Node strips the types.
FROM build AS migrate
USER node
WORKDIR /repo/packages/db
CMD ["node", "src/migrate.ts", "--ensure-app-role"]

# Worker: production dependencies only; runs TypeScript directly with Node's type stripping.
FROM build AS worker-deploy
RUN pnpm --filter @marketplace/worker deploy --prod /out

FROM node:26.13.1-slim AS worker
ENV NODE_ENV=production
WORKDIR /app
COPY --from=worker-deploy /out /app
# Same ownership trick as the web target: the shared app_storage volume inherits node ownership on first use.
RUN mkdir -p /data/storage && chown node:node /data/storage
USER node
CMD ["node", "src/index.ts"]

FROM node:26.13.1-slim AS web
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
WORKDIR /app
COPY --from=build /repo/apps/web/.output ./.output
# A fresh named volume mounted on a missing path is root-owned; create the path owned by node first so the
# volume inherits that ownership on first use.
RUN mkdir -p /data/storage && chown node:node /data/storage
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", ".output/server/index.mjs"]
