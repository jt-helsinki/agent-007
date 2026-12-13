# Railway

**Nothing has been deployed to Railway.** This page records what is prepared (task H08, decision #145), what was checked, and what is not verified. A single Linux VM running the Compose stack needs far less change; see [linux-and-cloud.md](linux-and-cloud.md).

## What is in the repository

| File | Purpose |
|---|---|
| `.railway/railway.ts` | Railway project configuration (Infrastructure as Code): Postgres, a bucket, and the services `migrate`, `web` and `worker`. The services have no source: Railway's own GitHub auto-deploy is off and the workflow below deploys them. Secrets are `preserve()`: never written to source. `.railway/package.json` pins the authoring package `railway` 3.19.1 (separate from the pnpm workspace). |
| `infrastructure/docker/migrate.Dockerfile`, `worker.Dockerfile` | Railway cannot choose a Docker build target, so each service has its own Dockerfile ending in the right stage. `web.Dockerfile` already ends in `web`. `pnpm check:stack` fails if their shared `build` stage drifts from `web.Dockerfile`. |
| `.github/workflows/deploy.yml`, `scripts/railway-deploy.sh` | Task H09, decision #147. At a CHECKPOINT a workflow runs: when a version tag `v*` is pushed (for example `git tag v0.5.0 && git push origin v0.5.0`) or by hand (Actions, deploy, Run workflow, choosing the branch or tag). A merge to `main` deploys nothing, and the commit must already be on `main` or the run is refused. It runs the FULL `scripts/check.sh` on an Ubuntu runner, and only if it passes deploys under the GitHub environment `production` (a GitHub Deployment). The script uploads `migrate`, `web` and `worker` in that order and waits for each deployment to REPORT SUCCESS (an upload or a queued state is not success); `migrate` also has to print its completion line (`app role ready`) in its logs, because a deployment can report success before the migrations ran. A failure stops the run. Needs one repository secret, a Railway project token (named in the workflow file). Actions are pinned to commit SHAs and the Railway CLI to an exact version. `pnpm test:railway-deploy` tests the script against a fake CLI. |
| `STORAGE_DRIVER=s3` and the `S3_*` variables | Files go to a bucket instead of the `app_storage` volume (Railway allows a volume on one service only). See [../storage.md](../storage.md). |

## What was checked

- `railway config plan` against the project (read only, **nothing applied**) reports `5 to add, 1 to change, 0 to destroy`: the database, the bucket and the three services. The existing staged `agent-007` service is not in the plan and is not touched.
- `bash scripts/storage-s3-smoke.sh` runs the storage adapter against a local S3-compatible server (`adobe/s3mock`): conditional create, multipart upload, range read, checksum, list and delete passed, and that server enforces `If-None-Match: *`. This says nothing about a Railway bucket.
- The full `scripts/check.sh` passes on the branch that added these (see the pull request).

## Not verified (Railway behaviour)

- **The workflow has never run.** It is verified only by parsing and by the script's offline tests. The first run is also the first run of the full check on Linux and amd64 (task H01), so expect it to fail and need fixes. Whether Railway reports a one-shot `migrate` deployment as SUCCESS, and how the CLI's JSON names the deployment id and status, were taken from Railway's documentation and the CLI help, not from a real deployment.
- **What gates a deploy:** only the checks and the rule that the commit is on `main`. Anyone who can push a `v*` tag or run the workflow can deploy, and a direct push to `main` is not blocked. Branch protection and tag protection are owner decisions and are not set.
- **Rollback:** migrations only go forward. Deploying an older tag after a newer migration ran can break the app; the safe way back is a restore.
- Whether a Railway bucket honours `If-None-Match: *`. The adapter also checks with a HEAD first, so a server that ignores the header still refuses an existing key except when two writers race on the same key. Run the smoke test's checks against the real bucket.
- Which environment variable names Railway gives the bucket, and that the app role's `DATABASE_URL` can be built from the Railway Postgres variables. Both are entered by hand (`preserve()`) for now.
- That the one-shot `migrate` service with `restartPolicyType: "NEVER"` behaves as a run-once job on Railway, and the order in which `migrate`, `web` and `worker` start. The worker also refuses to start beside a second instance; whether a Railway deploy briefly overlaps two is unknown.
- Memory and plan limits, and cost (the worker needs about 768 MB). Nothing about price was checked.
- Linux and amd64: the stack was only run on arm64 macOS (task H01).

## What does not carry over

- **Caddy and the Host check:** Railway terminates TLS. The whole web app is reachable on its public domain, including `/setup` (whoever reaches it first becomes the owner, decision #75) and the login page. Create the owner immediately after the first deploy.
- **Container hardening:** the Compose settings (`cap_drop`, read-only root, `no-new-privileges`, the `internal` network) have no Railway equivalent, and there is no egress filtering.
- **Backups:** `scripts/backup.sh` and `scripts/custody.sh` need a Docker host. Railway's database backups and bucket are a different mechanism; whether they meet decisions #80 and #81 is undecided, and the bucket has no backup at all.
- **Secrets:** `MARKETPLACE_CREDENTIAL_KEYS`, the bot token and the bucket keys live in Railway's variables. Keep `MARKETPLACE_CREDENTIAL_KEYS` somewhere else too: losing it makes every stored marketplace credential unreadable.

## Order of work if you go ahead

1. Merge the branch to `main`.
2. `railway config plan`, read it, then apply only after approving the exact plan. Applying creates billable resources. Create a Railway project token and add it as the repository secret the workflow names.
3. Set the `preserve()` variables in Railway (database URLs, secrets, bucket variables, `BETTER_AUTH_URL` and `APP_URL` as the public https origin). Generate a public domain for `web` only; give no domain to `worker` and no public proxy to Postgres.
4. Run `migrate` once, then start `web` and `worker`, create the owner at once, and record real output as in [linux-and-cloud.md](linux-and-cloud.md), *Before you call a Linux or cloud host ready*.
