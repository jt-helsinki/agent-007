# Linux and cloud

**Nothing on this page has been run on a real Linux host or an Intel Mac.** Task H01 (2026-12-26, [platform-verification.md](platform-verification.md)) built and ran the images as linux/arm64 (native) and linux/amd64 (emulated on Apple Silicon), ran the full check and stack smoke on the Mac, and probed the live Railway deployment. Statements below that say **unverified** are about Linux-host behaviour, which that run did not cover. This page lists what differs from the Mac guide, from the compose files and scripts, and says plainly what is unverified. The host decision #68 is accepted (2026-12-03): an always-on local Linux box with Docker Engine; ingress and TLS are #69. The site that is actually live runs on Railway ([railway.md](railway.md)).

The Docker production path is **not deployable** (Railway is a separate path, see [railway.md](railway.md)): `compose.prod.yaml` is a skeleton marked "NOT DEPLOYABLE until decisions #68 (host) and #69 (ingress/TLS)", and `pnpm stack:prod-preflight <env file>` fails by design while the proxy still mounts the development Caddyfile. Use this stack on a server only as a development-grade system behind a private network or VPN, and only after reading the sections below.

## What stays the same

Same Compose files, same scripts, same ports and same procedures as [setup-and-first-run.md](setup-and-first-run.md), [upgrades.md](upgrades.md) and [backup-and-restore.md](backup-and-restore.md). The scripts are bash and python3 and call `docker compose`. The backup scripts are written to be portable (they fall back between `stat -f` and `stat -c`, and between `shasum` and `sha256sum`, and the single-run lock uses Python's `fcntl.flock` because macOS has no `flock(1)`), but they have **not been run on Linux (unverified)**.

## What differs

| Topic | Detail |
|---|---|
| Docker | Docker Engine with the Compose plugin; the stack needs `depends_on` conditions and `up --wait`, verified only with Compose v5.7.1. Run the Docker daemon at boot (for example `systemctl enable docker`, **unverified**); the services' `restart: unless-stopped` then brings the stack back without a login session, which is the main practical advantage over a Mac. |
| Architecture | Base images are `node:26.13.1-slim`, `postgres:17.12`, `caddy:2.11.9-alpine`, `restic/restic:0.20.0`. Each publishes linux/amd64 and linux/arm64 (read from the registry, H01), and the web, worker and migrate images build and run as both (amd64 emulated; see [platform-verification.md](platform-verification.md)). Tags are not digest-pinned. The image-codec libraries are WebAssembly (jSquash), so no native image binaries are compiled. |
| `app_storage` volume | Must support **hard links** (finalising a write links the temp file into place). A named Docker volume on ext4 or xfs does. NFS, SMB and some bind mounts may not; use a named volume. `assertHardLinkSupport(STORAGE_ROOT)` fails with `io_error` otherwise (`docs/storage.md`). Files are 0600 and directories 0700 owned by uid 1000 (`node`). |
| Backup repository and password file | `backup.sh init` probes that the container user (uid 1000, `cap_drop: ALL`) can write the repository directory and read the password file. On Linux they must be owned by or readable to uid 1000: `sudo chown 1000:1000 <path>` (Docker Desktop on macOS maps ownership; Linux does not). Never run the backup as root: with every capability dropped root cannot read 0600 files owned by another uid (`docs/backup.md`). |
| Memory limits | web 768m, worker 768m, postgres 1g, proxy 128m, migrate 256m (one shot), and 1g for the backup containers during a run. `scripts/check-compose.sh` refuses a worker below 768m because deriving a 12 to 24 megapixel photo needs about 280 to 510 MB on top of the process (`docs/storage.md`, *Memory*; measured on arm64 macOS, not Linux). The sum of the steady-state limits is about 2.7 GB; a minimum host size is **unverified**. Memory limits need cgroup memory control on the host (kernel and swap-accounting settings: unverified). An out-of-memory kill of the worker costs the attempt; the job is retried (`docs/worker.md`). |
| Pids and capabilities | Application containers drop all capabilities, forbid privilege gain, have a read-only root and a tmpfs `/tmp`. Rootless Docker, user namespaces and SELinux or AppArmor profiles were not tested. |
| Networks | `internal` has no host access (postgres, web, worker). `edge` is the outward route for the proxy, the worker (Telegram, marketplaces) and, since E04a, web (the Etsy sign-in exchanges its code at `api.etsy.com`); the database is never on it. The cost: before E04a a flaw in web could not send data out of the Docker stack, now it could, because `edge` has no egress filtering. No outbound fetch in `apps/web/src` takes a user-controlled URL (the Etsy fetch is limited to `api.etsy.com`); the alternatives are the token exchange in the worker, or an egress proxy that allows only the marketplace hosts. The stack has **no egress filtering**. `compose.dev.yaml` adds an extra `dev` network only to publish Postgres on `127.0.0.1:5433`; `compose.prod.yaml` does not. On a server do not use the dev override: the database port should not be published at all. (`pnpm stack:up` uses the dev override, so for a server you must write your own compose invocation; that is **not scripted or tested** here.) |
| Published ports | Only the proxy, on `127.0.0.1:${PROXY_PORT:-8088}`. Nothing is reachable from other machines. |
| Backups | Same scripts. The scheduler is cron or a systemd timer you write (nothing is shipped). Off-site: `docs/backup.md` (*Off-site copy*). |
| Clock | The host should run NTP; ages (worker heartbeat, backups) use the database clock, but order and token times depend on correct time (unverified consequences). |

## Reverse proxy and TLS (not decided)

The proxy in the stack is Caddy with `auto_https off`, plain HTTP on container port 8080, a Host check that answers 421 for anything other than `127.0.0.1`, and no certificates (`infrastructure/proxy/Caddyfile`). Public hostnames, TLS and which paths are reachable from outside are open decision **#69**. What the code already requires when that is done:

- `APP_URL` must be the public **https** origin; the web app refuses an http origin outside loopback when `NODE_ENV=production`, and `compose.prod.yaml` refuses to render without it. It is also the trusted origin and the OAuth redirect base (`<APP_URL>/api/oauth/callback`).
- The worker reads the same `APP_URL` for the review link; the preflight refuses a set `APP_URL` that is not https.
- A production Clerk instance needs a domain you own and live keys (`sk_live_`, `pk_live_`); `pnpm stack:prod-preflight` refuses test keys. `VITE_CLERK_PUBLISHABLE_KEY` is read at image build time.
- If a second proxy hop is placed in front of Caddy, set `TRUSTED_PROXY_CIDRS` to its network range so the client address resolves correctly (otherwise leave it empty).
- The Host allowlist in the Caddyfile must be replaced with the real names.
- The architecture says to expose only what a provider callback needs (the OAuth callback; a webhook is **not built**), never the database, worker or admin ports (`docs/architecture.md` section 11). The OAuth callback is the one raw route with no `Origin` check, by design (`docs/credential-vault.md`).
- There is no first-run window (decision #75 is obsolete): every data route needs a Clerk session, and Clerk lets in only people you invite. Keep sign-ups closed in the Clerk dashboard before any exposure.

## Cloud VM

The architecture says a cloud VPS uses the same image and configuration. The one cloud result is Railway: a read-only smoke of the live deployment on 2026-12-26 passed (see [platform-verification.md](platform-verification.md)); a VM was not tried. In addition to the above:

- A VM puts the data and the backup repository on the same provider unless you configure otherwise; configure the off-site copy and the custody bundle (`docs/backup.md`).
- Do not place `stack.env` or `backup.password` in an image, a repository, user-data that is logged, or a metadata service you do not control.
- Disk snapshots of the Postgres volume are not a substitute for `pnpm backup:run`; the backup is a `pg_dump` plus the storage volume taken in a fixed order (`docs/backup.md`).
- Decide time zone, retention and a heartbeat service yourself; none is provided.

## Before you call a Linux or cloud host ready

Run, and record the real output. H01 did items 1 and 2 on an arm64 Mac only, and items 3 and 4 not at all ([platform-verification.md](platform-verification.md)):

1. `bash scripts/check.sh` and `pnpm smoke` on the host's architecture.
2. `bash scripts/stack-smoke.sh` and `bash scripts/backup-smoke.sh` (manual, throwaway projects, need Docker).
3. A restore drill from a real backup ([backup-and-restore.md](backup-and-restore.md)).
4. A reboot test: does the stack return without anyone logging in?
