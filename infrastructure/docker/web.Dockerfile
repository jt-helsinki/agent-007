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
COPY packages/integrations/package.json packages/integrations/package.json
COPY packages/etsy/package.json packages/etsy/package.json
COPY packages/ebay/package.json packages/ebay/package.json
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
# Clerk's publishable key is public by design but Vite reads it at BUILD time (import.meta.env), so it must arrive as a build argument (compose `build.args`,
# or a Railway service variable of the same name).
ARG VITE_CLERK_PUBLISHABLE_KEY
RUN pnpm --filter @marketplace/web build

# One-shot migration runner (packages/db): applies the drizzle SQL migrations with the OWNER DATABASE_URL, installs/upgrades
# Graphile Worker's own schema (graphile_worker, owner rights needed), then creates or updates the least-privilege app role and its
# grants on both schemas from APP_DB_PASSWORD (both from the environment; neither is printed). Node strips the types.
FROM build AS migrate
USER node
WORKDIR /repo/packages/db
CMD ["node", "src/migrate.ts", "--ensure-app-role"]

# Worker (task I04). IMAGE LAYOUT: the worker is BUNDLED (vite build, apps/worker/vite.config.ts) into one file, dist/index.js, with
# @marketplace/db and @marketplace/domain inlined. They are raw TypeScript workspace packages and `pnpm deploy --prod` puts them under
# node_modules, where Node refuses to strip types, so running `node src/index.ts` from the deployed tree cannot work. Real npm
# dependencies (pg, graphile-worker, drizzle-orm, zod) stay external and are installed from the lockfile (production only; the
# workspace packages are devDependencies of the worker, so they are not copied). The image has no auth library (Clerk is web only) and no TypeScript.
FROM build AS worker-build
RUN pnpm --filter @marketplace/worker build
RUN pnpm --filter @marketplace/worker deploy --prod /out

FROM node:26.13.1-slim AS worker
ENV NODE_ENV=production
WORKDIR /app
COPY --from=worker-build /out /app
# The migration runner (dist/migrate.js, task H10) reads the drizzle SQL migrations from ../drizzle: the Railway worker's pre-deploy command runs it.
COPY --from=worker-build /repo/packages/db/drizzle /app/drizzle
# Same ownership trick as the web target: the shared app_storage volume inherits node ownership on first use.
RUN mkdir -p /data/storage && chown node:node /data/storage
USER node
CMD ["node", "dist/index.js"]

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
