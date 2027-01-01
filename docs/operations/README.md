# Operations guide (task H06)

For the person who runs this system: one owner, one host, one Docker Compose stack. Everything here was checked against the scripts, compose files and code in this repository on the date of the commit that added it. Where a statement could not be checked it says **unverified**, and where something is not built it says **not built**. Nothing here claims a test on Intel macOS or a real Linux host. Task H01 ran the stack on Docker Desktop for arm64 macOS, as linux/amd64 under emulation, and smoked the live Railway deployment; the details and what was not run are in [platform-verification.md](platform-verification.md).

## Pages

| Page | Read it when |
|---|---|
| [setup-and-first-run.md](setup-and-first-run.md) | You are installing, starting the stack for the first time or signing in for the first time. |
| [credentials-and-keys.md](credentials-and-keys.md) | You handle a secret: the vault key, the Restic password, the Telegram bot, a marketplace account. Includes rotation. |
| [mac-host.md](mac-host.md) | The host is a Mac: start at boot, sleep, power, network changes, what the app shows afterwards. |
| [linux-and-cloud.md](linux-and-cloud.md) | The host is Linux or a cloud VM: what differs and what is not decided yet. |
| [railway.md](railway.md) | Running on Railway: what is prepared, what was checked, what is not verified. |
| [platform-verification.md](platform-verification.md) | You need to know exactly what was tested on which platform (arm64, amd64 emulated, Railway) and what was not. |
| [upgrades.md](upgrades.md) | You are updating the code or the images. |
| [backup-and-restore.md](backup-and-restore.md) | You back up, run a restore drill or need to recover. |
| [troubleshooting.md](troubleshooting.md) | Something is red: a banner, a failed task, an alert that did not arrive. |
| [../pilot.md](../pilot.md) | You are about to run the first real listings: gates, monitoring, stop rules, rollback and the manual fallback (a plan, not yet run). |
| [adapter-authors.md](adapter-authors.md) | You want to add a marketplace provider. |

Deeper reference lives in the topic documents: [backup](../backup.md), [credential vault](../credential-vault.md), [worker](../worker.md), [storage](../storage.md), [notifications](../notifications.md), [Telegram](../telegram-grouping.md), [UI data contract](../ui-data-contract.md) and [adapters](../marketplace-adapters.md). These pages summarise and link; they do not replace them.

## Quick reference

| Thing | Value | Source |
|---|---|---|
| App URL (Docker stack) | `http://127.0.0.1:8088` (exactly this origin; `localhost` is refused with 421) | `compose.yaml`, `infrastructure/proxy/Caddyfile` |
| Dev server (not Docker) | `http://localhost:3000` | README |
| Proxy port override | `PROXY_PORT` (then `APP_URL` must be `http://127.0.0.1:<PROXY_PORT>`) | `compose.yaml` |
| Database on the host (dev override only) | `127.0.0.1:5433` (override `POSTGRES_PORT`) | `compose.dev.yaml` |
| Compose project name | `marketplace-manager` | `compose.yaml` |
| Services | `postgres`, `migrate` (one shot), `web`, `worker`, `proxy`; `backup` and `restic-restore` only with their profile | `compose.yaml`, `compose.backup.yaml` |
| Volumes | `marketplace_pgdata` (database), `app_storage` (photos, videos, report exports), prefixed by the project name | `compose.yaml` |
| Compose env file | `infrastructure/docker/stack.env` (git-ignored; created by `pnpm stack:init`) | `scripts/stack-init.sh` |
| Backup settings | `infrastructure/docker/backup.env` and `infrastructure/docker/backup.password` (git-ignored; created by `pnpm backup:init`) | `scripts/backup.sh` |
| Backup state on the host | `temp/backup-state/backups.jsonl` | `scripts/lib/backup-common.sh` |
| Health endpoint | `GET /api/health` answers `{"status":"ok"}` or 503 | `apps/web/src/routes/api.health.ts` |

The commands you will use, all from the repository root (each is a script in `package.json`):

| Command | What it does |
|---|---|
| `pnpm stack:up` | Creates `stack.env` and generates missing secrets (`stack:init`), builds, migrates, starts and waits until healthy. |
| `pnpm stack:down` | Stops the stack and keeps the volumes. Refuses `-v`, `--volumes` and `--rmi` unless `CONFIRM_DELETE_DATA=yes`. |
| `pnpm stack:upgrade` | Build, stop web and worker, back up, migrate, start. See [upgrades.md](upgrades.md). |
| `pnpm backup:init` | Once: creates the Restic repository and password file. |
| `pnpm backup:run` | One backup run. |
| `pnpm backup:restore` | Restore drill into a throwaway project (`scripts/restore.sh`). |
| `pnpm stack:prod-preflight <env file>` | Offline check of a production env file; fails today by design (decisions #68, #69). |
| `pnpm check:ops-docs` | Offline check of these pages (links, files, scripts, variables). |

Viewing logs (the compose files and env file must be given every time; there is no wrapper script):

```bash
docker compose --env-file infrastructure/docker/stack.env -f compose.yaml -f compose.dev.yaml logs --tail 100 worker
```

Replace `worker` with `web`, `migrate`, `postgres` or `proxy`. Logs rotate at 10 MB times 3 files per service. Workers never log titles, chat ids, tokens or provider text, so a log line is a fixed code.

## Status of what this system is today

- The Etsy adapter is built and wired (task E04a, offered only when `ETSY_API_KEY` and `ETSY_SHARED_SECRET` are set) but **not yet verified against the real Etsy API**: see `docs/etsy-adapter.md` (*Live check*). The eBay adapter is built and wired too (task E02, offered per environment when its keyset variables are set, see [credentials-and-keys.md](credentials-and-keys.md)) but **not verified against the real eBay API** (`docs/ebay-adapter.md`, *Live check*); the account-deletion notification endpoint eBay requires before Production is not built, by owner decision (#170), so eBay Production stays off. The two mock providers (`mock`, `mock_ledger`) always exist. See [adapter-authors.md](adapter-authors.md).
- Production deployment is **not deployable**: `compose.prod.yaml` is a skeleton until decision #68 (host) and #69 (ingress and TLS) are made.
- Off-site backup (SFTP, `backup.sh --offsite`), the custody bundle (`scripts/custody.sh`) and a heartbeat URL exist (task H02, decision #81) but are opt-in and were drilled only against a local SFTP container. Until you configure them, backups are a local Restic repository on the same host.
- Recovery mode (task H03): a restored copy comes up with external writes OFF, and `bash scripts/recovery.sh status|on|restart|fetch|resume --confirm` runs the live recovery (see [backup-and-restore.md](backup-and-restore.md)). Replacing the live database and volume is still not scripted.
- No scheduler runs backups. Run them by hand or from the host's cron or launchd (see [backup-and-restore.md](backup-and-restore.md)).

## Keeping these pages honest

`pnpm check:ops-docs` (part of `bash scripts/check.sh`) fails when a page links to a file or anchor that does not exist, names a `pnpm` script that is not in `package.json`, names a `scripts/...`, `infrastructure/...` or `compose...` path that is missing (git-ignored local files are allowed from a short list), or names an upper-case environment variable that no tracked file outside these pages mentions. It cannot check whether a described behaviour is still true; when you change the code behind a statement, update the page.
