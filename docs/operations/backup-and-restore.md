# Backup and restore

The full specification, key custody table, drill records and gaps are in [../backup.md](../backup.md). This page is the operator's routine. Decision #80: a **local** Restic repository. Off-site copy, a second disk, independent key custody and an external heartbeat are decision **#81, still open** (task H02): the repository is on the same host as the data, so it does not survive losing the host.

## What a backup holds

One snapshot per run containing: a `pg_dump` (custom format) of the whole application database including the `drizzle` and `graphile_worker` schemas, a secret-free `manifest.json`, and the `app_storage` volume (photos, videos, report exports; `tmp/` excluded). The dump is taken first and the files after, so every dumped row has its file.

What it does **not** hold, and you must keep separately:

| Not in the backup | Why it matters |
|---|---|
| `MARKETPLACE_CREDENTIAL_KEYS` and the rest of `stack.env` | Without the vault key the stored marketplace credentials are unreadable. A restore to a clean host needs it restored by hand first. |
| The Restic password file `infrastructure/docker/backup.password` | Without it the repository is unreadable. |
| Cluster roles | The restore recreates `marketplace_app` with a fresh password. |

See [credentials-and-keys.md](credentials-and-keys.md).

## One-time setup

```bash
pnpm backup:init
```

Creates `infrastructure/docker/backup.env` (two paths: `BACKUP_REPO_DIR`, default `~/marketplace-backups/restic`, and `BACKUP_PASSWORD_FILE`), the password file (random, never printed) and the repository. It needs the stack's `stack.env` and Docker. A second run changes nothing; an initialised repository whose password file is missing is refused. Then **copy the password file and `stack.env` to your custody store**.

## Taking a backup

```bash
pnpm backup:run                       # a run, the stack stays up
bash scripts/backup.sh --quiesce      # stops web and worker for the run (consistent row counts), starts them after
bash scripts/backup.sh --prune        # after a successful check: keep 48 hourly, 30 daily, 12 weekly, 12 monthly
bash scripts/backup.sh --prune --dry-run   # show what would be removed
bash scripts/backup.sh --deep-check   # restic check --read-data: reads every pack, slow
```

- A run without `--quiesce` while the app writes can drift from its row counts; the restore comparison then fails and says so. Use `--quiesce` for a backup you intend to drill.
- One run at a time (an exclusive lock). The result of every run, ok or failed with its stage, is one line in `temp/backup-state/backups.jsonl`, and best effort the database setting `backup.status`.
- **In the app:** Settings > Status shows Backup as OK, Old (more than 48 hours), Failed (with the stage) or Not reported. The banner raises "The last backup failed" or "The last backup is more than 48 hours old". The screen cannot start or restore a backup; only the host scripts can.
- A failed run replaces the last good record on the screen; the last good time stays in `backups.jsonl`.
- **Schedule:** nothing runs backups for you (no cron, no launchd, no scheduler in the repository). The architecture target is hourly database and new originals, nightly full, weekly `--deep-check`, monthly isolated restore, and a backup before every upgrade (`pnpm stack:upgrade` does that last one). Until a scheduler exists, run it by hand or from the host's cron or launchd; what environment (PATH to `pnpm` and `docker`) such a job needs is **unverified**.

## Restore drill (the only restore the scripts do)

```bash
bash scripts/restore.sh latest --target mm-restore-drill1     # or a run id or snapshot id instead of latest
bash scripts/restore.sh --cleanup --target mm-restore-drill1  # remove a kept copy
```

Rules enforced by the script:

- The target must match `mm-restore-[a-z0-9][a-z0-9-]{0,40}`. It refuses the live project name with any flag, a target whose volumes already exist (unless `--allow-existing-volumes`), and a missing run, target or password file.
- It restores into a **throwaway project** with its own volumes, no published ports and an internal-only network. It builds and pulls nothing: it tags the local `marketplace-manager-migrate` and `marketplace-manager-worker` images for the target, and stops if they are missing (so run it on a host where the stack has been built).
- Without `--keep` the throwaway project, its volumes and its image tags are removed at the end, whether it passed or not. `--keep` leaves a full copy (password hashes, sessions, personal data) in Docker volumes on this machine until `--cleanup`: remove it promptly.
- It never touches the live stack.

What it checks, and what a pass means: the dump's sha256 against the manifest; `pg_restore`; row counts of every table in `public`, `drizzle` and `graphile_worker` against the manifest; migration count and last hash; the least-privilege role made real (it logs in over the compose network from the worker container with its own URL, and a wrong password is refused); the files from the **same snapshot**; the worker starts and releases stale job locks (it prints locked jobs before and after); every `product_images` row and variant key is checked for existence, size and sha256 in a container with no network; files with no row are listed as orphans and never deleted. It ends with `RESTORE VERIFIED` on success. Real output from a drill is the evidence to record; the last recorded drills used a handful of rows and four small files (`docs/backup.md`, *Drills*), so **timings (RPO and RTO) on real data are unmeasured**. The architecture targets (hourly RPO, 2 h RTO) are claims to measure, not results.

Do a drill: after `backup:init`, after a significant schema change (re-run `bash scripts/backup-smoke.sh` too, a self-contained manual drill with synthetic data), after any change of host or Docker, and on the architecture's monthly cadence.

## Recovering the live system

**Not scripted.** Replacing the live database and volume destroys the current data, so it is a destructive, approval-gated operation (the recovery mode that follows it is scripted, task H03: see below). The outline from `docs/backup.md`, *Rolling back the live stack*:

1. Verify the run in a throwaway project (above).
2. Stop the stack (`pnpm stack:down`).
3. **Keep the current volumes** (do not delete them).
4. Restore the dump into a fresh database and the files into a fresh volume; run the app-role step; reconcile.
5. Restore `stack.env` (above all `MARKETPLACE_CREDENTIAL_KEYS`) from your custody store, then start.
6. Afterwards: after a restore, expect jobs that were in flight to re-run; run Automation > Status repairs "Check the job record" and "Restart stuck photo work" if anything is stuck, compare orders and listings with the marketplaces before trusting stock, and note that data newer than the backup is gone.

### Recovery mode (task H03)

While recovery mode is ON the worker sends **nothing** to a marketplace: every publish, update, delist and quantity change is held and comes back by itself within five minutes of the resume, and orders are still read. The banner says "Recovery mode is on". A restore (`restore.sh`) switches it on in its copy before the copy's worker starts. After you have put a restored database into place yourself:

1. `bash scripts/recovery.sh restart` (switches it on and resets the start time: a backup taken while recovery was on carries the old one; `on` is the idempotent form that keeps the first start time).
2. `bash scripts/recovery.sh fetch` queues the order fetch (it reaches back before the backup) and a reconciliation for every connected account. The worker must be running.
3. `bash scripts/recovery.sh status` until every account shows orders `ok` and reconciliation `ok`. Open reconciliation differences (Listings, differences) must each be resolved or ignored: they block the resume.
4. `bash scripts/recovery.sh resume --confirm`. It is refused until step 3 is complete, and without `--confirm`. After it, the held commands go out one by one (a sold item that is still listed is withdrawn then; nothing is relisted by itself).

If the setting is ever damaged, writes stay OFF. Held commands show as "pending" in Automation until the resume. The scripts are Docker Compose only: on Railway the same command is in the worker image (`node dist/recovery.js status|restart|fetch|resume --confirm`), but running it there was not drilled. See `docs/backup.md`, *Recovery mode*, for what is and is not held and the measured (test data only) recovery times.

## Rules that are never broken

- **Never `docker compose down -v` on the live project, never `docker volume rm` on its volumes.** `pnpm stack:down` refuses `-v`, `--volumes` and `--rmi` unless `CONFIRM_DELETE_DATA=yes`; that variable exists for deliberate deletion, not routine use.
- Restore only into `mm-restore-*` throwaway projects.
- Never print, log or paste the Restic password or the key ring.
- Never copy `stack.env` into the repository or the Restic repository.
- Never prune before you have a good drilled backup you trust.

## Personal data

A snapshot holds everything in the database: password hashes, sessions, buyer personal data once orders exist, and the photos. A deletion in the live database does not reach older snapshots; they age out only through `--prune` retention. `restore.sh --keep` leaves a full copy on this machine until `--cleanup`. Anyone holding the repository and its password can restore all of it. The privacy review required before production must state this window (architecture section 11).

## Known gaps (owners)

Off-site, key custody and heartbeat: built in H02 (#81), not yet run against your real remote (see `docs/backup.md`). Recovery mode (writes held, fetch, reconcile, explicit resume) is built and drilled on test data and the mock provider (H03); replacing the live data is not scripted. Scheduler: OPS and H02. Linux, Intel and uid 1000 ownership of bind mounts: H01 did not cover them (no Linux host). `--deep-check` and timings at real data size: H02.
