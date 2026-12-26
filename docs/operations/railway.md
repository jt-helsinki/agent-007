# Railway

**The Clerk build runs on Railway** (deployed 2026-12-14; smoked read-only on 2026-12-26, [platform-verification.md](platform-verification.md)); the GitHub workflow has never run. This page records what is prepared (task H08, decision #145), what was checked, and what is not verified. A single Linux VM running the Compose stack needs far less change; see [linux-and-cloud.md](linux-and-cloud.md).

## What is in the repository

| File | Purpose |
|---|---|
| `.railway/railway.ts` | Railway project configuration (Infrastructure as Code): Postgres, a bucket, and the services `web` and `worker`. The worker's PRE-DEPLOY command runs the migrations (task H10, decision #152). The services have no source: Railway's own GitHub auto-deploy is off and the workflow below deploys them. Secrets are `preserve()`: never written to source. `.railway/package.json` pins the authoring package `railway` 3.19.1 (separate from the pnpm workspace). |
| `infrastructure/docker/worker.Dockerfile` | Railway cannot choose a Docker build target, so the worker has its own Dockerfile ending in the `worker` stage. `web.Dockerfile` already ends in `web`. `pnpm check:stack` fails if the shared `build` stage drifts from `web.Dockerfile`, or if the worker stage stops copying the migration SQL. |
| `packages/db/src/migrate.ts` (bundled as `dist/migrate.js` in the worker image) | The migration runner, bundled with the worker and run as its Railway pre-deploy command (`node /app/dist/migrate.js --ensure-app-role`). It reads the owner url from `MIGRATION_DATABASE_URL` (else `DATABASE_URL`) and the SQL from `/app/drizzle`. A failed migration stops the deploy (Railway does not retry a pre-deploy command). Only the worker, which has no public domain, receives the owner url; web keeps the limited database role. Tested against a scratch database by `apps/worker/test/migrate-bundle.test.ts`. |
| `.github/workflows/deploy.yml`, `scripts/railway-deploy.sh` | Task H09, decision #147. At a CHECKPOINT a workflow runs: when a version tag `v*` is pushed (for example `git tag v0.5.0 && git push origin v0.5.0`) or by hand (Actions, deploy, Run workflow, choosing the branch or tag). A merge to `main` deploys nothing, and the commit must already be on `main` or the run is refused. It runs the FULL `scripts/check.sh` on an Ubuntu runner, and only if it passes deploys under the GitHub environment `production` (a GitHub Deployment). The script uploads `worker` and then `web` and waits for each deployment to REPORT SUCCESS (an upload or a queued state is not success). The worker's pre-deploy command runs the migrations first, so a failed migration fails the worker deployment and web is never deployed. A failure stops the run. Needs one repository secret, a Railway project token (named in the workflow file). Actions are pinned to commit SHAs and the Railway CLI to an exact version. `pnpm test:railway-deploy` tests the script against a fake CLI. |
| `STORAGE_DRIVER=s3` and the `S3_*` variables | Files go to a bucket instead of the `app_storage` volume (Railway allows a volume on one service only). See [../storage.md](../storage.md). |

## What was checked

- **Postgres versions (task H11).** The stack, the tests and the backup tooling use Postgres 17.12. Railway's Postgres template creates version **18**, and the config file cannot pin it. The full test step passes on 17.12 and on 18.7 (Debian). Postgres 18 reports a deleted row that others still reference (`ON DELETE RESTRICT`) as SQLSTATE `23001` instead of `23503`, and lists NOT NULL constraints in `pg_constraint`; both are handled. **Not handled:** the backup tooling's `pg_dump` is version 17 and cannot dump an 18 server, so `scripts/backup.sh` will not work against the Railway database (task H02 follow-up).

- `railway config plan` against the project (read only, **nothing applied**) reports `5 to add, 1 to change, 0 to destroy`: the database, the bucket and the three services. The existing staged `agent-007` service is not in the plan and is not touched.
- `bash scripts/storage-s3-smoke.sh` runs the storage adapter against a local S3-compatible server (`adobe/s3mock`): conditional create, multipart upload, range read, checksum, list and delete passed, and that server enforces `If-None-Match: *`. This says nothing about a Railway bucket.
- The full `scripts/check.sh` passes on the branch that added these (see the pull request).

## Not verified (Railway behaviour)

- **The workflow has never run.** It is verified only by parsing and by the script's offline tests. The first run is also the first run of the full check on Linux and amd64 (task H01), so expect it to fail and need fixes. How the CLI's JSON names the deployment id and status was taken from Railway's documentation and the CLI help, not from a real deployment.
- **What gates a deploy:** only the checks and the rule that the commit is on `main`. Anyone who can push a `v*` tag or run the workflow can deploy, and a direct push to `main` is not blocked. Branch protection and tag protection are owner decisions and are not set.
- **Rollback:** migrations only go forward. Deploying an older tag after a newer migration ran can break the app; the safe way back is a restore.
- Whether a Railway bucket honours `If-None-Match: *`. The adapter also checks with a HEAD first, so a server that ignores the header still refuses an existing key except when two writers race on the same key. Run the smoke test's checks against the real bucket.
- Which environment variable names Railway gives the bucket, and that the app role's `DATABASE_URL` can be built from the Railway Postgres variables. Both are entered by hand (`preserve()`) for now.
- How Railway runs the pre-deploy command in practice: that `node /app/dist/migrate.js` finds `/app/drizzle` and the owner url there, and that it can reach the database on the private network. Unverified until a real deploy.
- **Read in Railway's deployment documentation (2026-12-14), not yet seen in practice:** a pre-deploy command runs between build and deploy in a separate container, must exit 0, is not retried, and a failure stops the deployment; it has no time limit unless one is set, so the config sets `preDeployTimeoutSeconds` to 600. A service with no health check (the worker) counts as `Active` as soon as its container starts. The old deployment is then sent SIGTERM and, by default, given **0 seconds** before SIGKILL, so the config sets `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` to 30 (the worker's graceful shutdown takes up to 20 seconds); the new worker waits up to 45 seconds for the database lock. A service whose process exits with code 0 ends as `Completed`, not `SUCCESS`, which is why a run-once `migrate` service was dropped.
- Memory and plan limits, and cost (the worker needs about 768 MB). Nothing about price was checked.
- Linux and amd64: the images were also built and run as linux/amd64 under emulation (task H01); the full check has not run on Linux.

**Current state (plain):** the Clerk build (tasks H12 and H13, merged to `main`) was deployed to Railway on 2026-12-14 from a local machine with `railway up` (worker first, then web). The site is `https://prodlis.fyi` (a custom domain on `web`, certificate issued by Railway); its Clerk production instance, DNS, SSL and mail are verified. Sign-ups must stay closed (invite only) in the Clerk dashboard, which the code cannot check. `/robots.txt` disallows all crawlers (task H14); that is a request, not access control.

## What does not carry over

- **Caddy and the Host check:** Railway terminates TLS. The whole web app is reachable on its public domain, including Clerk's `/sign-in` and `/sign-up` pages. Every data route needs a Clerk session and Clerk lets in only invited people, so keep sign-ups closed in the Clerk dashboard (the code cannot check it). There is no first-run window any more (decision #75 is obsolete).
- **Container hardening:** the Compose settings (`cap_drop`, read-only root, `no-new-privileges`, the `internal` network) have no Railway equivalent, and there is no egress filtering.
- **Backups:** `scripts/backup.sh` and `scripts/custody.sh` need a Docker host. Railway's database backups and bucket are a different mechanism; whether they meet decisions #80 and #81 is undecided, and the bucket has no backup at all.
- **Secrets:** `MARKETPLACE_CREDENTIAL_KEYS`, the bot token and the bucket keys live in Railway's variables. Keep `MARKETPLACE_CREDENTIAL_KEYS` somewhere else too: losing it makes every stored marketplace credential unreadable.

## Order of work if you go ahead

1. Merge the branch to `main`.
2. `railway config plan`, read it, then apply only after approving the exact plan. Applying creates billable resources. Create a Railway project token and add it as the repository secret the workflow names.
3. Set the `preserve()` variables in Railway (database URLs, secrets, bucket variables, `CLERK_SECRET_KEY`, `VITE_CLERK_PUBLISHABLE_KEY` (a service variable of that name reaches the build) and `APP_URL` as the public https origin). Generate a public domain for `web` only; give no domain to `worker` and no public proxy to Postgres.
4. Deploy (tag or Run workflow): the worker's pre-deploy command migrates, then `web` starts. Sign in through Clerk, and record real output as in [linux-and-cloud.md](linux-and-cloud.md), *Before you call a Linux or cloud host ready*.
