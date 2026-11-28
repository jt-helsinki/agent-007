# Marketplace Manager (repo: agent-007)

A single-seller inventory, marketplace-listing, sales and reporting workspace for eBay and Etsy, with Telegram photo capture. Work is at the start of phase P0: the web app is a stack spike (task F01), and most of the product is not built yet.

## Run it

Needs Node 26 LTS (the verified line), pnpm 12 and Docker.

```bash
pnpm install
cp apps/web/.env.example apps/web/.env   # then set BETTER_AUTH_SECRET (empty in the example; below)
cp infrastructure/docker/stack.env.example infrastructure/docker/stack.env   # development defaults, for Docker Compose
pnpm db:up                               # PostgreSQL 17 in Docker on localhost:5433
pnpm db:migrate
pnpm dev                                 # http://localhost:3000
pnpm test                                # integration tests against the Docker database
pnpm smoke                               # production build, run as a real Node server
```

### First run: create the owner

`apps/web/.env` needs `BETTER_AUTH_SECRET` (at least 32 characters, for example `openssl rand -base64 48`; keep it out of git and never reuse it for anything else) and `BETTER_AUTH_URL` (the public origin, `http://localhost:3000` locally). The app refuses to start auth without them. After `pnpm db:migrate` and `pnpm dev`, open `/setup` once and create the owner (email, name, password of 15 to 128 characters, not a very common one). `/setup` then disappears (it redirects to `/login`) and there is no public sign-up. **First-run window (decision #75): whoever reaches `/setup` first becomes the owner, so do not expose the app to a network before you have completed setup.** `HOST=127.0.0.1` (in `.env.example`) keeps first runs on loopback until the owner exists; change it only afterwards, behind the reverse proxy. If the owner is lost, recovery is an operator action on the database, not a web page.

### Docker stack

Runs web, worker, PostgreSQL, a one-shot migration and Caddy in containers. Only Caddy is published (`127.0.0.1:8088`, plain HTTP, Caddy runs as a non-root user on container port 8080); the database is on a private network.

```bash
pnpm stack:up      # creates stack.env and a random BETTER_AUTH_SECRET if missing (pnpm stack:init), builds, migrates, starts and waits until healthy; open http://127.0.0.1:8088 (that exact origin: BETTER_AUTH_URL)
pnpm stack:down    # stop (volumes are kept); scripts/stack-down.sh refuses -v, --volumes and --rmi unless CONFIRM_DELETE_DATA=yes
pnpm db:up         # Postgres only (runs stack:init first); pnpm db:down stops only Postgres
```

- Files: `compose.yaml` (base) + `compose.dev.yaml` (publishes Postgres on `127.0.0.1:5433`). `compose.prod.yaml` is a skeleton that is NOT DEPLOYABLE until decisions #68 (host) and #69 (ingress/TLS); check an env file with `pnpm stack:prod-preflight <env file>`. `compose.backup.yaml` is a restic skeleton, off by default: `pnpm backup:version` needs `RESTIC_REPOSITORY` and `RESTIC_PASSWORD` set (destinations are open decision #70). Every compose command passes `--env-file infrastructure/docker/stack.env`, so Compose never reads the repo-root `.env`.
- Ports: override with `PROXY_PORT` and `POSTGRES_PORT` for parallel runs; `BETTER_AUTH_URL` must then be `http://127.0.0.1:<PROXY_PORT>`. Caddy answers 421 for any other Host (`localhost` included).
- Passwords: `POSTGRES_PASSWORD` is applied only when the data volume is first created; changing it later does not change the database. Use URL-safe characters only (`A-Za-z0-9._~-`): it is embedded in `DATABASE_URL`.
- First-run window (decision #75): whoever reaches `/setup` first becomes the owner. The stack is bound to 127.0.0.1; complete setup before exposing anything.
- If `migrate` fails (the stack then does not start): `docker compose --env-file infrastructure/docker/stack.env -f compose.yaml -f compose.dev.yaml logs migrate`.
- Checks: `pnpm check:stack` (offline invariants, part of `bash scripts/check.sh`), `pnpm test:stack-init`; `bash scripts/stack-smoke.sh` is a manual end-to-end run in a throwaway project (needs Docker).
- Verified on Docker Desktop for arm64 macOS only. amd64, Linux and Colima are unverified until H01, and no multi-arch build exists. Needs Docker Compose with `depends_on` conditions and `up --wait`; verified only with v5.7.1, older versions are untested.
- An existing `app_storage` volume created before this change is root-owned and not writable by the web user (UID 1000); a fresh volume is fine.

## Where things are

- Specs: `docs/requirements.md`, `docs/architecture.md`, `docs/product-design.md`, `docs/implementation-plan.md`; provider findings in `docs/feasibility.md`.
- Working rules for people and agents: `AGENTS.md` and `CLAUDE.md`.
- Tasks, phases and decisions: GitHub Issues and Milestones, shown on the Kanban board at https://github.com/users/jt-helsinki/projects/1. How to use it: `docs/agentic-kit.md`.
- Agent workflow (`/x-supervised`, `/x-milestone`, `/x-autonomous`): `.claude/workflows/WORKFLOW_POLICY.md`.
- Third-party notices: `THIRD_PARTY_NOTICES.md`.
