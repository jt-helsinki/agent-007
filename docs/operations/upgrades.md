# Upgrades

An upgrade is: get the new code, then run **`pnpm stack:upgrade`** (`scripts/upgrade.sh`). It takes a backup first and will not migrate without one. There are no down migrations, so the way back from a bad upgrade is a restore.

## Before you start

1. The backup must be initialised and working: `pnpm backup:init` was run once, and `infrastructure/docker/backup.env`, `backup.password` and the repository exist. The script refuses to start otherwise, before anything is stopped (`backup repository is not initialised`). See [backup-and-restore.md](backup-and-restore.md).
2. Read what changed. Migrations are append-only SQL files in `packages/db/drizzle/`; look at the new ones before you apply them (`git log -- packages/db/drizzle`). A migration that drops or rewrites data needs the owner's approval under the project's policy; the upgrade script does not judge that.
3. Make sure `stack.env` has every key the new `stack.env.example` has: `pnpm stack:init` (also run by `pnpm stack:up`) appends missing keys with the example's values and fills empty secrets. `pnpm stack:upgrade` does **not** run it, so run `pnpm stack:init` first if the example changed.
4. Tell yourself the downtime: web and worker are stopped while the backup runs. Telegram keeps unacknowledged messages for 24 hours and the job queue is in PostgreSQL, so a short stop loses nothing, but sales are not noticed while the worker is down.

```bash
git pull                 # or however you obtain the new revision
pnpm install             # only needed if you will run checks or dev commands on the host
pnpm stack:init          # picks up new stack.env keys, never replaces a secret
pnpm stack:upgrade
```

## What `pnpm stack:upgrade` does

In this order (`scripts/upgrade.sh`):

| Step | Action | If it fails |
|---|---|---|
| 1 | Refuse unless the backup is configured and its repository initialised. | Nothing was stopped. |
| 2 | `docker compose build`: build the new images. Nothing is stopped yet. | Nothing changed. Fix the build and re-run. |
| 3 | Stop `web` and `worker` (so the backup is consistent; the worker waits for in-flight jobs up to its 30 s grace period). | |
| 4 | `scripts/backup.sh --assume-quiesced`: dump, manifest, Restic snapshot, `restic check`. | Web and worker are **started again**, migrate is **not** run, exit 1. Fix the backup, re-run. |
| 5 | Run the one-shot `migrate` service: drizzle migrations, Graphile Worker's schema, the app role and its grants. Forward only. | The stack **stays stopped**. The script prints the id of the backup it just took. |
| 6 | `docker compose up -d --wait`: start everything and wait until healthy. | The schema is already upgraded. The script prints the same hint. |

The upgrade never prunes old backups (retention only runs with `--prune`).

## Verifying after an upgrade

1. The script ends with `upgrade ok`.
2. `GET http://127.0.0.1:8088/api/health` answers ok. Settings > Status: worker running, Telegram running (if configured).
3. Automation > Status: no new failed tasks; queued work drains.
4. Keep the pre-upgrade backup (its run id is in `temp/backup-state/backups.jsonl`) until you are satisfied.
5. If the change touched the schema or storage layout, run `bash scripts/backup-smoke.sh` (manual, needs Docker) on the new tree and a restore drill; `docs/backup.md` lists re-drilling after schema changes as expected.

## Rolling back

There are no down migrations, so reverting the code alone is **not** safe once a migration has run: the old code would meet a newer schema. The way back is the backup taken just before:

1. Verify it in a throwaway project: `bash scripts/restore.sh <run id> --target mm-restore-rollback`. This proves the backup restores and shows its row counts and migration state.
2. Replacing the **live** database and volume with that backup destroys the current data. That is a gated, destructive step that needs the owner's explicit approval, and it is **not scripted** (recovery mode, task H03, is scripted: `bash scripts/recovery.sh`; replacing the live data is not). The outline in `docs/backup.md` (*Rolling back the live stack*): verify the run, stop the stack, keep the current volumes, restore the dump into a fresh database and the files into a fresh volume, run the app-role step, reconcile, then start. Do not improvise `down -v`.

## Version pinning (what you can rely on)

| Thing | Pinned to | Where |
|---|---|---|
| Node | 26 LTS, `.node-version`, `engines` `>=26 <27`; images use `node:26.13.1-slim` | `package.json`, `infrastructure/docker/web.Dockerfile` |
| pnpm | 12.23.0 (`packageManager`; installed with `npm` inside the image) | `package.json` |
| npm dependencies | exact versions with `pnpm-lock.yaml`; the images install with `--frozen-lockfile` | `pnpm-lock.yaml` |
| PostgreSQL | `postgres:17.12` | `compose.yaml` |
| Caddy | `caddy:2.11.9-alpine` | `compose.yaml` |
| Restic | `restic/restic:0.20.0` | `compose.backup.yaml` |
| Graphile Worker | 0.18.0 (its own SQL migrations are applied by the migrate service; only this version was run) | `docs/worker.md` |

`scripts/check-compose.sh` (`pnpm check:stack`) keeps images pinned. Changing any pin is a code change with its own checks: run `bash scripts/check.sh`, then upgrade as above. A **PostgreSQL major version upgrade** is not covered by any script or page here (the data directory is not compatible across majors; a dump and restore is the usual path); it is **unverified and needs its own plan**.

## Things that are not upgrades

- `pnpm stack:up` rebuilds and migrates **without a backup**. Use it for starting and for configuration changes; use `pnpm stack:upgrade` for code or image changes.
- Re-applying the database role grants happens on every migrate run, so a Graphile minor upgrade's new objects are covered (not tested beyond 0.18.0).
