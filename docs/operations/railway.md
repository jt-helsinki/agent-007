# Railway

**Nothing has been deployed to Railway.** This page records what is prepared (task H08, decision #145), what was checked, and what is not verified. A single Linux VM running the Compose stack needs far less change; see [linux-and-cloud.md](linux-and-cloud.md).

## What is in the repository

| File | Purpose |
|---|---|
| `.railway/railway.ts` | Railway project configuration (Infrastructure as Code): Postgres, a bucket, and the services `migrate`, `web` and `worker`, all from this repository's `main` branch. Secrets are `preserve()`: never written to source. `.railway/package.json` pins the authoring package `railway` 3.19.1 (separate from the pnpm workspace). |
| `infrastructure/docker/migrate.Dockerfile`, `worker.Dockerfile` | Railway cannot choose a Docker build target, so each service has its own Dockerfile ending in the right stage. `web.Dockerfile` already ends in `web`. `pnpm check:stack` fails if their shared `build` stage drifts from `web.Dockerfile`. |
| `STORAGE_DRIVER=s3` and the `S3_*` variables | Files go to a bucket instead of the `app_storage` volume (Railway allows a volume on one service only). See [../storage.md](../storage.md). |

## What was checked

- `railway config plan` against the project (read only, **nothing applied**) reports `5 to add, 1 to change, 0 to destroy`: the database, the bucket and the three services. The existing staged `agent-007` service is not in the plan and is not touched.
- `bash scripts/storage-s3-smoke.sh` runs the storage adapter against a local S3-compatible server (`adobe/s3mock`): conditional create, multipart upload, range read, checksum, list and delete passed, and that server enforces `If-None-Match: *`. This says nothing about a Railway bucket.
- The full `scripts/check.sh` passes on the branch that added these (see the pull request).

## Not verified (Railway behaviour)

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

1. Merge the branch to `main` (the services build from `main`).
2. `railway config plan`, read it, then apply only after approving the exact plan. Applying creates billable resources.
3. Set the `preserve()` variables in Railway (database URLs, secrets, bucket variables, `BETTER_AUTH_URL` and `APP_URL` as the public https origin). Generate a public domain for `web` only; give no domain to `worker` and no public proxy to Postgres.
4. Run `migrate` once, then start `web` and `worker`, create the owner at once, and record real output as in [linux-and-cloud.md](linux-and-cloud.md), *Before you call a Linux or cloud host ready*.
