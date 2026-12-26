# Marketplace Manager (repo: agent-007)

A single-seller inventory, marketplace-listing, sales and reporting workspace for eBay and Etsy, with Telegram photo capture. Work is at the start of phase P0: the web app is a stack spike (task F01), and most of the product is not built yet.

## Run it

Needs Node 26 LTS (the verified line), pnpm 12 and Docker.

```bash
pnpm install
cp apps/web/.env.example apps/web/.env   # then set the Clerk keys and APP_URL (below)
cp infrastructure/docker/stack.env.example infrastructure/docker/stack.env   # development defaults, for Docker Compose
pnpm db:up                               # PostgreSQL 17 in Docker on localhost:5433
pnpm db:migrate                          # applies packages/db/drizzle with the OWNER url from apps/web/.env
pnpm dev                                 # http://localhost:3000
pnpm test                                # integration tests against the Docker database
pnpm smoke                               # production build, run as a real Node server
```

### First run: sign in with Clerk

Sign-in is Clerk (decision #158). `apps/web/.env` needs `CLERK_SECRET_KEY` (a secret from the Clerk dashboard; never print or commit it), `VITE_CLERK_PUBLISHABLE_KEY` (public, but Vite reads it at build time) and `APP_URL` (the public origin, `http://localhost:3000` locally; the only origin a state-changing request may come from). Without the keys every request to web fails. Clerk's own pages are `/sign-in` and `/sign-up`; close sign-ups in the Clerk dashboard and invite people instead. There is no first-run window: the app can be reached by anyone, but every data route needs a Clerk session and Clerk lets in only the people you invite. On their first sign-in a person is mirrored into the local `user` table (the first becomes the workspace owner, everyone after an operator; only a verified primary e-mail is accepted). The app stores no password, session or IP; Clerk holds those.

### Database: schema, migrations, owner vs app role

The schema lives in `packages/db` (`@marketplace/db`; the tables and invariants are summarised in `docs/data-model.md`). `pnpm db:generate` creates a migration after a schema change; migrations are append-only (never edit an applied one, never `drizzle-kit push`). `pnpm db:migrate` applies them. There are two database identities:

- **Owner** (`marketplace`, `POSTGRES_PASSWORD`): owns the schema and runs migrations. Host-side `pnpm db:migrate`, `pnpm dev` and `pnpm test` use it through `DATABASE_URL` in `apps/web/.env`. In Docker only Postgres and the one-shot `migrate` service get it.
- **App role** (`marketplace_app`, `APP_DB_PASSWORD`): used by the `web` and `worker` containers. It can SELECT, INSERT, UPDATE and DELETE and nothing else (no DDL, no TRUNCATE, not a superuser, cannot become the owner; the same DML on Graphile Worker's `graphile_worker` schema plus EXECUTE on its functions). The `migrate` service installs that schema as the owner, creates the role and re-applies its grants after every migration run (`node src/migrate.ts --ensure-app-role`); `pnpm stack:init` generates a random URL-safe `APP_DB_PASSWORD` into `stack.env` when it is empty. The password is never in a migration or a log. `pnpm db:ensure-app-role` does the same step from the host (needs `APP_DB_PASSWORD` in the environment). Roles are cluster-wide: the tests use their own role (`marketplace_app_test`) and never touch the real one.

### Worker

`apps/worker` runs Graphile Worker (one replica; see `docs/worker.md`). `pnpm build` bundles it to `apps/worker/dist/index.js`; the container runs `node dist/index.js`. Locally: `pnpm build`, then `DATABASE_URL=<app role url> node apps/worker/dist/index.js` against a migrated database. `pnpm --filter @marketplace/worker test` runs its tests (real processes, the `marketplace_test` database; run it alone, not beside another test run). Jobs are enqueued only with `enqueueJob(tx, ...)` from `@marketplace/db`.

### Docker stack

Runs web, worker, PostgreSQL, a one-shot migration and Caddy in containers. Only Caddy is published (`127.0.0.1:8088`, plain HTTP, Caddy runs as a non-root user on container port 8080); the database is on a private network.

```bash
pnpm stack:up      # creates stack.env if missing (pnpm stack:init; add the Clerk keys to it), builds, migrates, starts and waits until healthy; open http://127.0.0.1:8088 (that exact origin: APP_URL)
pnpm stack:down    # stop (volumes are kept); scripts/stack-down.sh refuses -v, --volumes and --rmi unless CONFIRM_DELETE_DATA=yes
pnpm db:up         # Postgres only (runs stack:init first); pnpm db:down stops only Postgres
```

- Files: `compose.yaml` (base) + `compose.dev.yaml` (publishes Postgres on `127.0.0.1:5433`). `compose.prod.yaml` is a skeleton that is NOT DEPLOYABLE until decisions #68 (host) and #69 (ingress/TLS); check an env file with `pnpm stack:prod-preflight <env file>`. `compose.backup.yaml` (task I06) is off by default: `pnpm backup:init`, `pnpm backup:run`, `scripts/restore.sh` (throwaway project only), `pnpm stack:upgrade`, `bash scripts/backup-smoke.sh` (manual); a local Restic repository (decision #80), see `docs/backup.md` (keep the Restic password file off this host). Off-site is open decision #81. Every compose command passes `--env-file infrastructure/docker/stack.env`, so Compose never reads the repo-root `.env`.
- Ports: override with `PROXY_PORT` and `POSTGRES_PORT` for parallel runs; `APP_URL` must then be `http://127.0.0.1:<PROXY_PORT>`. Caddy answers 421 for any other Host (`localhost` included).
- Passwords: `POSTGRES_PASSWORD` (the owner) is applied only when the data volume is first created; changing it later does not change the database. `APP_DB_PASSWORD` (the app role) is applied by `migrate` on every run, so changing it in `stack.env` and re-running `pnpm stack:up` rotates it. Use URL-safe characters only (`A-Za-z0-9._~-`) for both: they are embedded in `DATABASE_URL`. An older `stack.env` without `APP_DB_PASSWORD` gets one on the next `pnpm stack:up` / `pnpm db:up`.
- Sign-in: Clerk keys (`CLERK_SECRET_KEY`, `VITE_CLERK_PUBLISHABLE_KEY`) go in `stack.env`; compose passes the publishable key to the web image build as a build argument. `pnpm smoke` covers the signed-out surface only (fake keys).
- If `migrate` fails (the stack then does not start): `docker compose --env-file infrastructure/docker/stack.env -f compose.yaml -f compose.dev.yaml logs migrate`.
- Checks: `pnpm check:stack` (offline invariants, part of `bash scripts/check.sh`), `pnpm test:stack-init`; `bash scripts/stack-smoke.sh` is a manual end-to-end run in a throwaway project (needs Docker).
- Verified on Docker Desktop for arm64 macOS; the images also build and run as linux/amd64 under emulation (H01, `docs/operations/platform-verification.md`). A real Linux host, Intel Macs and Colima are unverified. Needs Docker Compose with `depends_on` conditions and `up --wait`; verified only with v5.7.1, older versions are untested.
- An existing `app_storage` volume created before this change is root-owned and not writable by the web user (UID 1000); a fresh volume is fine.

## Where things are

- Specs: `docs/requirements.md`, `docs/architecture.md`, `docs/product-design.md`, `docs/implementation-plan.md`; provider findings in `docs/feasibility.md`.
- Operator guide (setup, credentials and keys, Mac and Linux hosts, upgrades, backup and restore, troubleshooting, adapter authors): `docs/operations/README.md` (task H06).
- Working rules for people and agents: `AGENTS.md` and `CLAUDE.md`.
- Tasks, phases and decisions: GitHub Issues and Milestones, shown on the Kanban board at https://github.com/users/jt-helsinki/projects/1. How to use it: `docs/agentic-kit.md`.
- Agent workflow (`/x-supervised`, `/x-milestone`, `/x-autonomous`): `.claude/workflows/WORKFLOW_POLICY.md`.
- Third-party notices: `THIRD_PARTY_NOTICES.md`.
