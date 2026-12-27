# Platform verification (task H01)

What was run, on what, and what was not. Run on **2026-12-26** on one Apple Silicon Mac. Production is Linux (decision #68: an always-on Linux box; the live site is on Railway); development is a Mac. The numbers below come from commands run that day, except the two Railway deployment ids, which are from 2026-12-14. Anything not run says **not run**. The command output was kept in the working session, not in the repository.

## Environment

| Item | Value |
|---|---|
| Host | macOS 27.2.1 (Darwin 27.2.0), arm64 (Apple Silicon) |
| Docker | Docker Desktop, Engine 29.10.2 (linux/arm64 VM, 4 CPUs, about 47 GiB), client 29.5.3, Compose 5.8.1, buildx 0.39.0, containerd image store |
| Host tools | Node v26.3.0 (the images use 26.13.1), pnpm 12.23.0 |
| Image base | `node:26.13.1-slim` (Debian 13, glibc 2.41), `postgres:17.12`, `caddy:2.11.9-alpine`, `restic/restic:0.20.0`; all by version tag, **not by digest** (owner decision on H01: tags only) |
| Cloud | Railway project `gleaming-ambition`, environment `production`, domain `https://prodlis.fyi` |

## Native or emulated

| Platform | How it was run | Status |
|---|---|---|
| macOS arm64, host | `bash scripts/check.sh`, `pnpm smoke` | native |
| linux/arm64 containers | Docker Desktop VM | native (the VM is arm64) |
| linux/amd64 containers | the same Docker Desktop, with `--platform linux/amd64` / `DOCKER_DEFAULT_PLATFORM=linux/amd64` | **emulated** (QEMU or Rosetta; which one Docker Desktop used was not recorded). It shows the images and code run on x86-64 Linux, not its speed or memory use. |
| Railway | the live deployment, probed read-only with `curl` and the Railway CLI | real hosting; its CPU architecture was not shown by anything run here |

## Results

| Check | Command | Result |
|---|---|---|
| Native packages have Linux builds | `grep` over `pnpm-lock.yaml` | `linux-x64-gnu` and `linux-arm64-gnu` (plus musl and others) exist for every native dependency: oxlint, rolldown, tailwindcss oxide, the TypeScript native build. The image codecs are WebAssembly (jSquash), so nothing is compiled. The images are glibc, which matches. |
| Image builds | `docker buildx build --platform linux/<arch> --target <web\|worker\|migrate> -f infrastructure/docker/web.Dockerfile --load .` | all six builds exit 0 (native 24 s, 7 s, 18 s; emulated 56 s, 10 s, 12 s, with warm layer cache). `docker image inspect` reports `linux/arm64` and `linux/amd64` as asked; `node -e` prints `arm64` and `x64` with v26.13.1 in the matching image. |
| Base images publish both platforms | `docker manifest inspect <image>` | `postgres:17.12`, `node:26.13.1-slim`, `caddy:2.11.9-alpine`, `restic/restic:0.20.0` all list linux/amd64 and linux/arm64. In the stack run, Postgres and Caddy ran as amd64 (Postgres pulled with `--platform linux/amd64`); Restic was **not run** on amd64. |
| Full repository check | `bash scripts/check.sh` (arm64 macOS) | every step PASS: typecheck, lint, test (6 vitest suites, 4,069 tests, plus the worker's 581 `node:test` tests, 0 failures), build, licences, stack checks, backup tests (134), Railway deploy tests, prod preflight |
| Docker stack smoke, native | `bash scripts/stack-smoke.sh` | all 41 checks passed (after the script fixes below) |
| Docker stack smoke, amd64 | `DOCKER_DEFAULT_PLATFORM=linux/amd64 bash scripts/stack-smoke.sh` | all 41 checks passed with Postgres, Caddy, web, worker and migrate running as amd64 (first start, migrations, app role limits, worker job end to end, persistence, fail-closed health, graceful worker stop) |
| Production build | `pnpm smoke` | 8 of 8 passed, including the new security-headers test |
| Railway, read only | `curl`, `railway deployment list`, `railway logs` | `GET /`, `/api/health` (`{"status":"ok"}`), `/robots.txt`, `/sign-in`, `/sign-up` answer 200; `/api/auth/get-session` 404; `/api/exports/<id>` 401; a POST with a foreign Origin to the upload route 403; TLS 1.3, Let's Encrypt certificate to 2027-03-14; the worker logs heartbeats. Web deployment `909fa841` and worker deployment `cf745f07` are SUCCESS (both from 2026-12-14, the latest on that date). |

## Found and fixed in H01

- **`scripts/stack-smoke.sh` was out of date.** It still probed Better Auth routes that task H13 removed (two false failures), and its worker-stop check ran while Docker was restarting the worker, which exits 1 by design when it loses the database (a third false failure). It now asserts those routes answer 404 and waits for a healthy worker first.
- **The Railway site served no baseline security headers.** Those headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, a `frame-ancestors` CSP) were set only by Caddy, which Railway does not have (finding H04-F05 had been marked fixed for the Docker stack only). The app now sets them itself, only where a route has not set its own: `apps/web/src/server/security-headers.ts` as the first request middleware in `start.ts`, and Nitro route rules in `vite.config.ts` for the static files (`/assets/**`, `/robots.txt`), which are served before the middleware (the production smoke caught this). Tests: `test/security-headers.test.ts` (8, including a two-way comparison with the Caddyfile and the thrown-response path) and `test-smoke/smoke.test.ts` (a page, JSON, a 401, a 404, the CSRF 403, `/robots.txt` and an asset). **It is not yet seen live:** it reaches Railway at the next deploy. No HSTS, as in the Caddyfile: it is hard to undo and is an owner decision.

## Not run, and unsupported or unknown combinations

- **Decision #68 asks for more than was possible here.** Production is an always-on Linux box with Docker Engine, and H01 must report the exact Linux distribution, kernel and Docker Engine version tested, and verify that a cold reboot brings the stack back without a login. **Not run: there was no Linux host, so no distribution, kernel or reboot result exists.** The same goes for Intel macOS.
- Linux-specific behaviour therefore stays unverified: published `127.0.0.1` ports and internal-network isolation, `cap_drop`, the uid 1000 ownership of the backup repository bind mount (`sudo chown 1000:1000`), cgroup memory limits, rootless Docker, Colima.
- **Memory figures** (worker 768m, derivation peak 278 to 509 MB) were measured on arm64 macOS, not on x86 Linux.
- **`scripts/check.sh` ran only on the arm64 Mac.** It has not run on Linux or natively on amd64 (the first run of the deploy workflow will be that).
- **`scripts/backup-smoke.sh`, a restore drill: not run** (backups are task H02, in progress).
- **No Railway redeploy.** The owner chose to smoke the existing deployment. The current code, the new headers and today's `main` have not been through the Railway build, `deploy.yml` has still never run, and no real Clerk sign-in has been tried behind the new headers.
- **Base images are not pinned by digest** (owner decision): a tag can move.
- **The attribution notices for the WebAssembly codecs** (IJG/BSD, asked for in the I03 review and parked for H01) were not done; they are not in H01's acceptance.
- Not probed on Railway, even after the fix: a Clerk handshake redirect (a 307 with Clerk query parameters) and a response that sets cookies. The code only adds headers.
- No combination was found that does not work. The only known incompatibility remains Railway's Postgres 18 against the version 17 backup tools (`railway.md`).

## After the next Railway deploy

1. `curl -sI https://prodlis.fyi/`, `/sign-in`, `/robots.txt` and one `/assets/*.css` file: all four baseline headers present.
2. Sign in once through Clerk in a browser and confirm it still works behind `form-action 'self'` and the other directives.
3. Record the result here and in the H04-F05 row of [../security-review.md](../security-review.md).

## Task E04a (Etsy wiring), 2026-12-27

Same machine as above (macOS on Apple Silicon, Docker Desktop). Run on the final code of the task:

- `web.Dockerfile` (targets `web` and `worker`) and `worker.Dockerfile` build for `linux/arm64` and, for `web` and `worker.Dockerfile`, `linux/amd64` (emulated), with `packages/etsy/package.json` copied before `pnpm install --frozen-lockfile`. The arm64 worker image starts `node`.
- `bash scripts/stack-smoke.sh`: 41 of 41 natively (arm64), with web on the `edge` network (the Etsy sign-in exchanges its code at api.etsy.com). Not repeated as all-amd64 for this task.
- `pnpm smoke` (production build): 8 of 8. `bash scripts/check.sh`: every step passes.
- **Not verified:** a real Linux host, Railway (nothing was redeployed: the new variables `ETSY_API_KEY` and `ETSY_SHARED_SECRET` must be set on the `web` and `worker` services before the next deploy), and Etsy itself beyond what `docs/etsy-adapter.md` (*Live check*) records.

## Task E02 (eBay adapter and wiring), 2026-12-27

Same machine as above (macOS on Apple Silicon, Docker Desktop). Run on the final code of the task:

- `web.Dockerfile` (targets `web` and `worker`) and `worker.Dockerfile` build for `linux/arm64`; `web` and `worker.Dockerfile` also for `linux/amd64` (emulated), with `packages/ebay/package.json` copied before `pnpm install --frozen-lockfile`.
- `bash scripts/stack-smoke.sh`: 41 of 41 natively (arm64), with the six `EBAY_*` variables passed through to web and worker (no value set, so eBay is not offered). `pnpm smoke`: 8 of 8. `bash scripts/check.sh`: every step passes.
- **Not verified:** a real Linux host, Railway (not redeployed: set `EBAY_APP_ID`, `EBAY_CERT_ID` and `EBAY_RUNAME` (a Sandbox keyset) on `web` and `worker` only when you start the sandbox check; the worker refuses a Production App ID: production is switched off, #170), and eBay itself (no keyset exists yet; `docs/ebay-adapter.md`, *Live check*).
