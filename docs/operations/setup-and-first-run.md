# Setup and first run

Two ways to run the system. The **Docker stack** is the one to operate; **development mode** (the app on the host, only PostgreSQL in Docker) is for changing code.

## Prerequisites

| Need | Detail | Source |
|---|---|---|
| Node 26 LTS | `.node-version`, `engines` (`>=26 <27`). Used on the host by `pnpm`; the images use `node:26.13.1-slim`. | `package.json`, `infrastructure/docker/web.Dockerfile` |
| pnpm 12.23.0 | `packageManager`. Every `pnpm stack:*` script is run through it. | `package.json` |
| Docker with Compose | Verified only with Docker Desktop on arm64 macOS and Compose v5.7.1. Needs `depends_on` conditions and `up --wait`. Older Compose, amd64, Linux and Colima are **unverified** (H01). | README |
| `openssl`, `git`, `python3`, `bash` | `scripts/stack-init.sh` needs `openssl` and `git` (it refuses to write `stack.env` unless git ignores it); backup scripts use `python3`. | `scripts/stack-init.sh`, `scripts/upgrade.sh` |
| Disk | Postgres data and `app_storage` are Docker volumes; originals are deleted only with a deleted product or as 24-hour-old unreferenced files by a daily task (`docs/storage.md`). Sizing: **unverified** (no measured figure exists). | |

No Docker image is pulled or built by reading these pages, but `pnpm stack:up` builds the three application images and pulls `postgres:17.12` and `caddy:2.11.9-alpine` on first use, so the first start needs network access.

## Docker stack: first start

```bash
pnpm install
pnpm stack:up
```

`pnpm stack:up` runs `scripts/stack-init.sh` first. It creates `infrastructure/docker/stack.env` from `stack.env.example` if missing (mode 0600) and fills three **empty** values with random ones, without printing them: `BETTER_AUTH_SECRET`, `APP_DB_PASSWORD` and `MARKETPLACE_CREDENTIAL_KEYS` (as `k1:<base64>`). An existing value is never replaced. It then builds the images, runs the one-shot `migrate` service (schema, Graphile Worker's own schema, the least-privilege role `marketplace_app`), starts `web`, `worker` and `proxy`, and waits until they are healthy.

Then:

1. **Copy `stack.env` into your key custody now** (a password manager plus an offline copy). It is not in the backup on purpose. See [credentials-and-keys.md](credentials-and-keys.md).
2. Open `http://127.0.0.1:8088` (this exact origin). `/setup` shows once.
3. Create the owner: email, name, a password of 15 to 128 characters that is not a very common one. `/setup` then redirects to `/login` for good; there is no public sign-up. If the owner is lost, recovery is an operator action on the database; there is no web page for it (README, *First run*).
4. Check `GET http://127.0.0.1:8088/api/health` answers `{"status":"ok"}`, and open **Settings**: it shows the worker, Telegram and backup status.

**First-run window (decision #75).** Whoever reaches `/setup` first becomes the owner. The stack publishes only `127.0.0.1:8088` (Caddy), so complete setup on the host itself before you expose anything. The database unique index `user_single_owner` makes a second owner impossible.

`stack.env` ships development defaults: `POSTGRES_PASSWORD=dev_only_password` (it is the database owner's password; the volume keeps it after first creation) and `BETTER_AUTH_URL=http://127.0.0.1:8088`. That is acceptable only because every port is loopback. Do not expose this stack as it is; see [linux-and-cloud.md](linux-and-cloud.md).

Useful variables in `stack.env` (names only; defaults in `infrastructure/docker/stack.env.example`):

| Variable | Used by | Meaning |
|---|---|---|
| `BETTER_AUTH_URL` | web | The one origin the browser uses. Must equal `http://127.0.0.1:<PROXY_PORT>` for the Docker stack. |
| `APP_URL` | worker | Base of the review link in Telegram messages; falls back to `BETTER_AUTH_URL`. |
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
cp apps/web/.env.example apps/web/.env              # then set BETTER_AUTH_SECRET (at least 32 characters)
pnpm db:up                                          # PostgreSQL only, on 127.0.0.1:5433
pnpm db:migrate                                     # owner URL from apps/web/.env
pnpm dev                                            # http://localhost:3000
```

`pnpm test` runs the whole chain against a separate database `marketplace_test` on the same Postgres; `pnpm smoke` builds and runs the production server. The full set of checks is `bash scripts/check.sh` (6 to 11 minutes; there is no hosted CI, decision #76). Parallel checkouts use their own test database through `MARKETPLACE_TEST_DB` (see `CLAUDE.md`, *Commands*).

## Optional pieces, in the order most owners add them

1. **Backups**: `pnpm backup:init` once, then `pnpm backup:run`. See [backup-and-restore.md](backup-and-restore.md). Do this before real data goes in.
2. **Telegram capture**: bot token and allowlist in `stack.env`. See [credentials-and-keys.md](credentials-and-keys.md).
3. **Notifications**: Settings screen, *Telegram notifications* (enabled flag and chat id). The poller also seeds it from the first accepted message's chat (`docs/telegram-grouping.md`).
4. **Marketplace accounts**: Settings screen, *Marketplace accounts*. Mock providers only today.

## What is not built

Real marketplace adapters, a deployable production configuration (TLS, hostnames), off-site backup, a backup scheduler, a recovery mode and changing the password from the web (Better Auth's `/change-password` is disabled over HTTP, `docs/ui-data-contract.md`, *Settings and operations*).
