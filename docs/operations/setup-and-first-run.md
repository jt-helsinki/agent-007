# Setup and first run

Two ways to run the system. The **Docker stack** is the one to operate; **development mode** (the app on the host, only PostgreSQL in Docker) is for changing code.

## Prerequisites

| Need | Detail | Source |
|---|---|---|
| Node 26 LTS | `.node-version`, `engines` (`>=26 <27`). Used on the host by `pnpm`; the images use `node:26.13.1-slim`. | `package.json`, `infrastructure/docker/web.Dockerfile` |
| pnpm 12.23.0 | `packageManager`. Every `pnpm stack:*` script is run through it. | `package.json` |
| Docker with Compose | Verified only with Docker Desktop on arm64 macOS and Compose v5.7.1. Needs `depends_on` conditions and `up --wait`. amd64 ran under emulation only (H01). Older Compose, a real Linux host and Colima are **unverified**. | README |
| `openssl`, `git`, `python3`, `bash` | `scripts/stack-init.sh` needs `openssl` and `git` (it refuses to write `stack.env` unless git ignores it); backup scripts use `python3`. | `scripts/stack-init.sh`, `scripts/upgrade.sh` |
| Disk | Postgres data and `app_storage` are Docker volumes; originals are never deleted automatically (`docs/storage.md`). Sizing: **unverified** (no measured figure exists). | |

No Docker image is pulled or built by reading these pages, but `pnpm stack:up` builds the three application images and pulls `postgres:17.12` and `caddy:2.11.9-alpine` on first use, so the first start needs network access.

## Docker stack: first start

```bash
pnpm install
pnpm stack:up
```

`pnpm stack:up` runs `scripts/stack-init.sh` first. It creates `infrastructure/docker/stack.env` from `stack.env.example` if missing (mode 0600) and fills two **empty** values with random ones, without printing them: `APP_DB_PASSWORD` and `MARKETPLACE_CREDENTIAL_KEYS` (as `k1:<base64>`). It cannot fill the Clerk keys: put `CLERK_SECRET_KEY` and `VITE_CLERK_PUBLISHABLE_KEY` from the Clerk dashboard into `stack.env` before `pnpm stack:up` (compose passes the publishable key to the web image build; without the keys every request to web fails). An existing value is never replaced. It then builds the images, runs the one-shot `migrate` service (schema, Graphile Worker's own schema, the least-privilege role `marketplace_app`), starts `web`, `worker` and `proxy`, and waits until they are healthy.

Then:

1. **Copy `stack.env` into your key custody now** (a password manager plus an offline copy). It is not in the backup on purpose. See [credentials-and-keys.md](credentials-and-keys.md).
2. Open `http://127.0.0.1:8088` (this exact origin). You land on Clerk's `/sign-in`. Sign-ups are closed in the Clerk dashboard: invite yourself there first. The first person Clerk lets in becomes the workspace owner, everyone after an operator. The app stores no password; if you lose access, recover the account with Clerk (dashboard), not with the app.
4. Check `GET http://127.0.0.1:8088/api/health` answers `{"status":"ok"}`, and open **Settings**: it shows the worker, Telegram and backup status.

**No first-run window.** Decision #75 (whoever reaches `/setup` first) is obsolete: there is no `/setup`. Anyone can reach the app, but every data route needs a Clerk session and Clerk lets in only the people you invite. Keep sign-ups closed in the Clerk dashboard (the code cannot check it); anyone Clerk lets in gets the whole workspace.

`stack.env` ships development defaults: `POSTGRES_PASSWORD=dev_only_password` (it is the database owner's password; the volume keeps it after first creation) and `APP_URL=http://127.0.0.1:8088`. That is acceptable only because every port is loopback. Do not expose this stack as it is; see [linux-and-cloud.md](linux-and-cloud.md).

Useful variables in `stack.env` (names only; defaults in `infrastructure/docker/stack.env.example`):

| Variable | Used by | Meaning |
|---|---|---|
| `APP_URL` | web, worker | web: the one origin the browser uses and the only origin a state-changing request may come from, and the base of the OAuth callback; must equal `http://127.0.0.1:<PROXY_PORT>` for the Docker stack. worker: base of the review link in Telegram messages. |
| `CLERK_SECRET_KEY` | web | Secret from the Clerk dashboard. Never print or commit it. |
| `VITE_CLERK_PUBLISHABLE_KEY` | web (build time) | Clerk publishable key; public, but read by Vite when the image is built. |
| `PROXY_PORT`, `POSTGRES_PORT` | compose | Host ports (8088, 5433). Override for parallel runs. |
| `MEDIA_VIDEO_MAX_MB` | web | Largest video upload in MiB (default 200, 1 to 1024). |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS`, `TELEGRAM_MODE` | worker | Telegram capture. Empty token means Telegram is off. See [credentials-and-keys.md](credentials-and-keys.md). |
| `AI_PROVIDER`, `AI_MONTHLY_BUDGET_MICROS`, `AI_BUDGET_CURRENCY` | worker | AI suggestions. Only the offline `fixture` provider exists; there is no AI key. Empty means AI is off. |
| `MARKETPLACE_CREDENTIAL_KEYS` | web and worker | The vault key ring. |

After editing `stack.env`, apply it with `pnpm stack:up` (Compose recreates the services whose environment changed).

## Stop, start, restart

```bash
pnpm stack:down     # stops; volumes are kept
pnpm stack:up       # starts again (also re-runs the migrate service, which is idempotent)
```

All services use `restart: unless-stopped`, except the one-shot `migrate`. To restart one service by hand:

```bash
docker compose --env-file infrastructure/docker/stack.env -f compose.yaml -f compose.dev.yaml restart worker
```

Never run `docker compose down -v` or `docker volume rm` on the live project: that deletes the database or the photos. `stack:down` enforces this for `-v`, `--volumes` and `--rmi`.

The worker must run as **exactly one replica**: it takes a database advisory lock and a second worker exits (`docs/worker.md`, *Contract*). Do not scale it.

## Development mode (code changes)

Only for working on the code; the commands are in the README and `CLAUDE.md`.

```bash
cp apps/web/.env.example apps/web/.env              # then set CLERK_SECRET_KEY, VITE_CLERK_PUBLISHABLE_KEY and APP_URL
pnpm db:up                                          # PostgreSQL only, on 127.0.0.1:5433
pnpm db:migrate                                     # owner URL from apps/web/.env
pnpm dev                                            # http://localhost:3000
```

`pnpm test` runs the whole chain against a separate database `marketplace_test` on the same Postgres; `pnpm smoke` builds and runs the production server. The full set of checks is `bash scripts/check.sh` (6 to 11 minutes; there is no hosted CI, decision #76). Parallel checkouts use their own test database through `MARKETPLACE_TEST_DB` (see `CLAUDE.md`, *Commands*).

## Optional pieces, in the order most owners add them

1. **Backups**: `pnpm backup:init` once, then `pnpm backup:run`. See [backup-and-restore.md](backup-and-restore.md). Do this before real data goes in.
2. **Telegram capture**: bot token and allowlist in `stack.env`. See [credentials-and-keys.md](credentials-and-keys.md).
3. **Notifications**: Settings screen, *Telegram notifications* (enabled flag and chat id). The poller also seeds it from the first accepted message's chat (`docs/telegram-grouping.md`).
4. **Marketplace accounts**: Settings screen, *Marketplace accounts*. The two mock providers always; Etsy and eBay appear only when their app keys are configured ([credentials-and-keys.md](credentials-and-keys.md)), and neither is verified against the real marketplace yet.

## What is not built

Real marketplace adapters, a deployable production configuration (TLS, hostnames), off-site backup, a backup scheduler and changing the password (recovery mode is built: `bash scripts/recovery.sh`) (the app holds none; use Clerk's account page).
