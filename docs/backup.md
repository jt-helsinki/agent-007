# Backup and restore (task I06)

Decision #80 (accepted): I06 builds against a LOCAL Restic repository with a real restore drill. The off-site repository, a second
disk or NAS, independent key custody, the retention budget and the external heartbeat are **decision #81, still OPEN**, owned by
**H02**. Nothing here decides or implements them. Everything below is local-repository only.

Scripts: `scripts/backup.sh` (`pnpm backup:init`, `pnpm backup:run`), `scripts/restore.sh` (`pnpm backup:restore`),
`scripts/upgrade.sh` (`pnpm stack:upgrade`), `scripts/backup-smoke.sh` (manual, Docker), offline tests `scripts/test-backup.sh`
(`pnpm test:backup`, in `scripts/check.sh`, includes `scripts/check-compose-mutation-test.sh`). Shared code: `scripts/lib/`.

## What is backed up, and in what order

One run (`bash scripts/backup.sh`) does, in this order:

1. **`pg_dump`** of the whole application database, custom format, as the database OWNER, over the Postgres container's local
   socket (`docker compose exec`, no password on the wire). It includes `public`, `drizzle` (`__drizzle_migrations`) and
   `graphile_worker` (Graphile Worker's own schema: jobs, queues, its migrations). It does NOT include cluster roles (see
   *The `marketplace_app` role*).
2. A **manifest** (`manifest.json`, no secrets): run id, time, git commit and dirty flag, app version, migration count and last
   migration hash, `graphile_worker` presence and migration count, exact row counts of every table in `public`, `drizzle` and
   `graphile_worker`, the dump's size, sha256 and schemas, the storage file and byte counts, and tool versions. The builder
   (`scripts/lib/backup-tool.py`) refuses to write anything that contains a secret value from the environment, from `stack.env`
   or `backup.env`, or from the Restic password file, or a database URL with a password.
3. **One Restic snapshot** with the dump + manifest (streamed into the backup container's tmpfs, never staged on a host path) and
   the `app_storage` volume, `tmp/` excluded, tagged `marketplace` and `run:<run id>`. The dump is complete before Restic reads the
   volume. An upload writes its file before its row (`docs/storage.md`), so every dumped row has its file in the snapshot. Extra
   files (an upload in progress, a file without a row) are orphans: backed up, reported by the restore, never deleted.
4. **`restic check`** (structure; `--deep-check` reads every pack). A failure fails the run.
5. Retention only with `--prune` (`--prune --dry-run` shows what would go): `restic forget --keep-hourly 48 --keep-daily 30
   --keep-weekly 12 --keep-monthly 12 --prune` (architecture §11). `RESTIC_KEEP_*` must be non-negative integers and not all zero.
   `scripts/upgrade.sh` never prunes.

Row counts are read right after the dump. A run without `--quiesce` while the app writes can drift; the restore comparison then
fails and says so. One run at a time: `backup.sh` takes an exclusive `flock` on `$BACKUP_STATE_DIR/.lock` (default
`temp/backup-state/.lock`) and refuses a second run. Every run, ok or failed (with the stage it failed at), appends one JSON line
to `temp/backup-state/backups.jsonl` (git-ignored, local) and, best effort, upserts the database setting `backup.status` (see *Status in the app*). With `--quiesce`, web and worker are started again whatever happens.

## Setup

```
bash scripts/backup.sh init
```

Creates `infrastructure/docker/backup.env` (git-ignored, 0600) with `BACKUP_REPO_DIR` (default `~/marketplace-backups/restic`) and
`BACKUP_PASSWORD_FILE` (default `infrastructure/docker/backup.password`, git-ignored), generates the password file (64 hex
characters, 0600, never printed), probes that the container user (uid 1000) can write the repository and read the password file,
then runs `restic init`. A second run changes nothing. An initialised repository whose password file is missing is refused (no new
password is generated: restore the file from your custody copy). A non-empty directory that is not a Restic repository is refused.

The password is a FILE, bind-mounted read-only at `/run/secrets/restic_password` and read through `RESTIC_PASSWORD_FILE`. It is never
an environment variable, so `docker inspect` does not show it; `scripts/check-compose.sh` asserts that no service has
`RESTIC_PASSWORD` in its environment. `backup.env` holds only the two paths, never the app's secrets.

## Key custody (runbook)

A backup is only as recoverable as the keys kept apart from it. Keep these **somewhere other than this host** (a password manager
plus an offline copy), and never in this git repository:

| What | Where it lives here | What losing it means |
|---|---|---|
| Restic password file (`BACKUP_PASSWORD_FILE`) | `infrastructure/docker/backup.password` | Every backup in the repository is unreadable. No recovery. |
| `infrastructure/docker/backup.env` | repository path settings | Recreate by hand; harmless without the password. |
| `stack.env`: `POSTGRES_PASSWORD`, `APP_DB_PASSWORD` | `infrastructure/docker/stack.env` | The restore uses fresh random passwords, so a restore works without them. A rebuilt live stack needs new ones set. |
| `stack.env`: `BETTER_AUTH_SECRET` | same | No data lost. Better Auth 1.7.28 reads the session cookie with `getSignedCookie(..., ctx.context.secret)` (`dist/api/routes/session.mjs`), so after a change existing cookies no longer verify and the owner signs in again (read in the source, not tested end to end). |
| `stack.env`: `MARKETPLACE_CREDENTIAL_KEYS` (task M03, decision #114) | same | **NOT in the backup, on purpose** (a backup that held both the encrypted credentials and their key would protect nothing). Lose it and every stored marketplace credential is unreadable: the accounts must be reconnected (their remote listings are untouched). A restore to a clean host therefore needs this key restored by hand BEFORE the accounts work. Off-site custody of it is open decision #81 (H02). |

`stack.env` is NOT in the backup, on purpose: these scripts never read or copy it. Copy it into your custody store by hand after
`pnpm stack:init` and after each rotation. Never copy it into the repository, a worktree or the Restic repository.

Whoever holds the Restic password and the repository can restore everything: password hashes, sessions, personal data. Treat the
password as owner-level access.

**Gap against J6 (Recovery):** J6 asks to restore the database, files AND credentials to a clean environment after host loss. Today
the credentials are a manual custody step, not part of an automated recovery, and the repository sits on the same host as the data
(host loss loses both). Owner: **H02** (with decision #81). No secret escrow is built here.

## The `marketplace_app` role

`pg_dump` of one database never carries cluster roles. `restore.sh` creates a bare placeholder `marketplace_app NOLOGIN` first
(Graphile's row level security POLICIES name it, so `pg_restore` needs it even with `--no-privileges`), restores, then runs the
existing `--ensure-app-role` step (the `migrate` image) that makes it the real least-privilege role: login, a password (random,
generated for the throwaway project, never the live one) and every grant.

## Restore drill

```
bash scripts/restore.sh <run-id | snapshot-id | latest> --target mm-restore-<name> [--allow-existing-volumes] [--keep]
bash scripts/restore.sh --cleanup --target mm-restore-<name>
```

Refused: the live project name (any flag), a target not matching `mm-restore-[a-z0-9][a-z0-9-]{0,40}`, existing target volumes
(unless `--allow-existing-volumes`), a missing selector, target or password file. Nothing is built or pulled: it tags local
`<prefix>-migrate` and `<prefix>-worker` images (prefix `RESTORE_SOURCE_IMAGES`, default the live project) and stops if one is
missing. The throwaway project has its own volumes, no published ports and an internal-only network. Without `--keep` it is removed
at the end, success or failure (`down -v --remove-orphans` on that project only, plus the image tags it made).

Steps and checks: resolve the snapshot, check the dump's sha256 against the manifest, placeholder role, `pg_restore --no-privileges
--no-owner`, compare row counts (including `graphile_worker` jobs and queues) and migration state with the manifest, ensure-app-role,
restore the files from the SAME snapshot, start the worker (it releases stale locks; the drill counts locked jobs before and after),
then verify: `graphile_worker` present; the app role authenticates **from the worker container over the compose network with its own
`DATABASE_URL`** and reads `public` and `graphile_worker`, and the same connection with a wrong password is refused (28P01, so the
network path requires the password); and the **storage reconcile**: every `product_images` row and `variants[].key` is checked for
size and sha256 in a container with no network, read-only root, `cap_drop: ALL` and uid 1000. Keys outside the storage key grammar
(`..`, a leading `/`, control characters, `|`, `tmp/`) are reported INVALID and never read. Files without a row are reported as
orphans and never deleted.

### Status in the app (task OPS02)

The web service cannot see the host state file or the Restic repository (no new volume mounts, and it must never touch the repository), so `scripts/backup.sh` writes ONE small record into the database through the same owner `psql` it already uses (`record_backup_status` in `scripts/lib/backup-common.sh`): `settings['backup.status']` = `{ runId, status: ok|failed, finishedAt (database clock), stage, check: structure|deep, quiesced }`. No path, snapshot id, hash, password or secret; every value is matched against a strict pattern before it goes into SQL. The write is best effort: if it fails the script only warns and the run's result stays in `backups.jsonl`; the Settings screen then shows "Not reported". The latest run wins, so a failed run replaces the last ok record (the Settings screen shows "Last run failed" and the stage; the last good time is in `backups.jsonl`). The record is written AFTER the dump, so a restored database carries the previous run's record. The Settings screen and the banner mark a run older than 48 hours or a failed one (`docs/ui-data-contract.md`, *Settings and operations*). Checked offline in `scripts/test-backup.sh`; the SQL was also run against a real PostgreSQL.

### Rolling back the live stack

Not scripted. `restore.sh` only restores into a throwaway project, which proves a backup is good. Replacing the live database and
volume with a backup destroys the current data, so it is a gated destructive operation (policy approval gates). Outline for the
owner: verify the run with `restore.sh`, stop the stack, keep the current volumes, restore the dump into a fresh database and the
files into a fresh volume, run `--ensure-app-role`, reconcile, then start. `scripts/upgrade.sh` prints a pointer here when a
migration or the start after it fails. Owner of a scripted live recovery with recovery mode: **H02** (with OPS02 for the UI).

## The backup container, and what was verified

`compose.backup.yaml` (`backup` and `restic-restore`): `cap_drop: ALL`, `no-new-privileges`, read-only root, tmpfs only with
`noexec,nosuid`, `network_mode: none`, no ports, `user: "1000:1000"`, limits. Files on `app_storage` are 0600/0700 owned by uid 1000.
With every capability dropped, root cannot read them, so the container must run as uid 1000. Verified in the drill: as root with
`cap_drop: ALL` the volume gives "Permission denied" on `originals/`; as uid 1000 the backup read every file (its read check would
have failed the run otherwise) and the reconcile hashed them. `app_storage` is read-only in `backup`; the repository is its only
writable mount. `restic-restore` mounts the repository read-only and the throwaway project's own `app_storage` read-write.

`scripts/check-compose.sh` encodes these as offline invariants. `scripts/check-compose-mutation-test.sh` (run by `test:backup`)
applies 17 named mutations to a copy (cap_drop removed, a capability added, root user, network, published port, writable root,
no-new-privileges removed, tmpfs without noexec, unpinned image, password as an environment variable, writable password file,
writable `app_storage`, writable repository in restore, Compose allowed to create the repository directory, Docker socket mounted,
each profile changed) and requires the specific message for each.

On Linux the host repository directory and the password file must be writable/readable by uid 1000 (`sudo chown 1000:1000 ...`;
`backup.sh init` probes and prints this). Docker Desktop on macOS maps ownership. Owner: **H01**.

## Personal data and retention

- A snapshot holds everything in the database: password hashes, sessions, buyer personal data once orders exist, and the photos.
- A GDPR erasure in the live database does not reach older snapshots. They age out only through retention (`--prune`). The privacy
  review (architecture §11, EU/GDPR before production) must state this window.
- `restore.sh --keep` leaves a full copy (personal data included) in Docker volumes on this machine until `--cleanup`. Remove it as
  soon as you are done.
- Anyone with the repository and its password can restore all of it (see *Key custody*).

## Schedule recommendation (not automated)

Nothing runs `backup.sh` on a timer (no cron, no launchd job, no scheduler is configured by this task). Architecture §11 target:
hourly database and new originals, nightly full run, weekly `--deep-check`, monthly isolated restore (`restore.sh`), and a backup
before every upgrade (`scripts/upgrade.sh` does this). Until then run it by hand or from the host's cron/launchd. Example crontab lines (an example only: nothing installs them;
replace `<repo>` and keep the Restic password file out of the crontab and environment):

```
0 * * * *   cd <repo> && bash scripts/backup.sh run --quiesce
30 2 * * *  cd <repo> && bash scripts/backup.sh run --quiesce --prune
0 4 * * 0   cd <repo> && bash scripts/backup.sh run --deep-check
```

The monthly isolated restore stays manual (`restore.sh`). The hourly and nightly lines are not yet proven unattended: `--quiesce`
stops web and worker for the duration, so pick times accordingly (unverified).

## What is NOT done or NOT verified, and who owns it

| Gap | Owner |
|---|---|
| Off-site copy, second disk/NAS, independent key custody, external heartbeat (one host loses data and repository together) | H02, decision #81 |
| Credentials as part of recovery (J6); a scripted live rollback and recovery mode (external writes off, overlap fetch, reconcile) | H02 (OPS02 for the recovery banner) |
| Backup status for the app (R30, `/backups` page): only `temp/backup-state/backups.jsonl` exists | OPS02 Settings and backup UI (OPS01 for job/alert history) |
| Scheduler (hourly/nightly/weekly/monthly) | OPS01 / H02 |
| Linux and Intel hosts, uid 1000 ownership of the bind mounts | H01 |
| `--deep-check` at scale, RPO/RTO measured on real data volume (the drills used a handful of rows and four small files) | H02 |
| ~~Re-drill after I05 merges~~ done 2026-12-06 (see *Drills*) | H02 |

## Drills

### Smoke drill on the merged tree, 2026-12-06 (task H02)

`bash scripts/backup-smoke.sh` from `origin/main` (arm64 macOS, Docker Desktop). **All passed**, 68 s: snapshot of a 238737-byte dump and
4 files; dump sha256 matched; 47 tables matched the manifest; 21 migrations applied and the last hash matched; app role authenticated
over the compose network and a wrong password was refused; locked jobs 1 before, 0 after worker start; reconcile `rows=3 files=4
invalid=0 missing=0 mismatched=0 orphans=1`; the password appeared in no output; the throwaway projects were removed. This closes the
post-I05 re-drill. Still not covered: `--deep-check`, realistic data volume, Linux or Intel, off-site copy, credentials.

### Smoke drill (`scripts/backup-smoke.sh`), 2026-11-28

`bash scripts/backup-smoke.sh` on the development machine (arm64 macOS, Docker Desktop, Compose 5.7.1, restic 0.20.0, postgres
17.12). It built the migrate and worker images for a throwaway project from local base images (no pull), seeded it (one workspace,
one product, two originals with rows, one derivative in `variants`, one orphan file, a `tmp/` leftover, one job locked by a "dead
worker"), initialised a throwaway repository and password file, ran `backup.sh`, then `restore.sh latest` into
`mm-restore-bsmoke-<pid>`. Result: **all passed**, 45 s.

- backup: snapshot of a 192378-byte dump and 4 storage files (223000 bytes); `restic check` ok; state line ok; the password appeared
  in no output or state file.
- restore: dump sha256 matched; `pg_restore` ok; **40 tables** (public, drizzle, graphile_worker) matched the manifest's row counts;
  migration state 8 and last hash matched; ensure-app-role ok; files restored; worker healthy; locked jobs **1 before, 0 after**
  start; app role check `{"user":"marketplace_app","tcp":true,"refused":true}`; reconcile `rows=3 files=4 invalid=0 missing=0
  mismatched=0 orphans=1` (the orphan reported, not deleted); `RESTORE VERIFIED`.
- cleanup: both throwaway projects, their volumes, networks and image tags, and the temp directory were removed. The live project
  was not touched.

### First drill, 2026-11-28 (by hand, before the fix pass)

- Against the live dev stack (read-only use: `pg_dump` and a read-only volume mount): `backup.sh` without `--quiesce` dumped
  `marketplace_dev` (only the throwaway `spike_draft` table had rows; the dev stack still runs pre-I04 images, so no
  `graphile_worker` schema), 0 storage files, `restic check` ok. It proved the pipeline against the real stack without disturbing it.
- A synthetic throwaway source project, backed up and restored into a throwaway target: the same checks as the smoke drill passed
  then (35 tables at the time; the app role was checked over a socket connection inside the postgres container, which the fix pass
  replaced with the network check above). `scripts/upgrade.sh` was also run against that throwaway project: stop web and worker,
  backup `--assume-quiesced`, migrate, start, all healthy.

The rehearsals did not cover an off-site copy, `--deep-check`, realistic data volume, Linux or Intel, or a separate disk.
