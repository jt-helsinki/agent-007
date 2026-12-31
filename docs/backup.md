# Backup and restore (task I06)

Decision #80 (accepted): I06 builds against a LOCAL Restic repository with a real restore drill. Decision #81 (accepted 2026-12-03): the
off-site copy is an SFTP Restic repository on another host (task H02, section *Off-site copy*); a credential custody bundle covers the
secrets (`scripts/custody.sh`). Neither has been run against the owner's real remote host or real stack.env: see *What is NOT done*.
Without `--offsite` everything is local-repository only.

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
| `stack.env`: `CLERK_SECRET_KEY` | same | Not data and not in the backup: it can be re-issued in the Clerk dashboard. The app holds no password or session, so a restore signs nobody out (Clerk keeps sessions; unverified end to end). The earlier note that losing or changing `BETTER_AUTH_SECRET` signs everybody out no longer applies (superseded by Clerk, decision #158). |
| `stack.env`: `MARKETPLACE_CREDENTIAL_KEYS` (task M03, decision #114) | same | **NOT in the backup, on purpose** (a backup that held both the encrypted credentials and their key would protect nothing). Lose it and every stored marketplace credential is unreadable: the accounts must be reconnected (their remote listings are untouched). A restore to a clean host therefore needs this key restored by hand BEFORE the accounts work. It is in the custody bundle (`scripts/custody.sh`, below). |

`stack.env` is NOT in the backup, on purpose: these scripts never read or copy it. Copy it into your custody store by hand after
`pnpm stack:init` and after each rotation. Never copy it into the repository, a worktree or the Restic repository.

Whoever holds the Restic password and the repository can restore everything: password hashes, sessions, personal data. Treat the
password as owner-level access.

**Credentials (J6) and the custody bundle.** `bash scripts/custody.sh export <new-file>` packs `stack.env` (so also
`MARKETPLACE_CREDENTIAL_KEYS`), `backup.env`, the local and off-site Restic password files, the off-site SSH key and `known_hosts` into ONE
encrypted file (AES-256-CBC, PBKDF2 600000 iterations, then an HMAC-SHA256 over the ciphertext that is checked BEFORE decrypting, plus a SHA-256 manifest inside; extraction accepts plain files with plain names only). It is not `age` or GPG: CBC with an HMAC was chosen to need nothing beyond openssl and python3, and was reviewed but not independently cryptanalysed. The passphrase is a FILE (`CUSTODY_PASSPHRASE_FILE`, mode
600, never argv or the environment) and must differ from the Restic passwords (the first line is compared, whitespace ignored). While a command runs, plaintext copies sit in a mode-700 temp directory that a normal exit removes; a killed process can leave it behind. Keep the bundle away from this host and from the Restic
repositories (a password-manager attachment, an offline drive) and keep the passphrase somewhere else again. `custody.sh verify <bundle>`
decrypts in a temp directory, checks the manifest and says per file whether it still matches the live file (re-export after every rotation:
`stack:init`, a new credential-key entry, a new SSH key). `custody.sh restore <bundle> <new-empty-dir>` puts the files back at mode 600 on a
new host. Nothing but file names is printed. This is the credential half of recovery; transporting and storing the bundle is the owner's
step (nothing here uploads it anywhere). Verified offline with fake values (`pnpm test:backup`), not with the real stack.env.

## The `marketplace_app` role

`pg_dump` of one database never carries cluster roles. `restore.sh` creates a bare placeholder `marketplace_app NOLOGIN` first
(Graphile's row level security POLICIES name it, so `pg_restore` needs it even with `--no-privileges`), restores, then runs the
existing `--ensure-app-role` step (the `migrate` image) that makes it the real least-privilege role: login, a password (random,
generated for the throwaway project, never the live one) and every grant.

## Off-site copy (task H02, decision #81)

Decision #81: an encrypted Restic repository over **SFTP to another host the owner controls**, in addition to the local repository (#80).
No host is committed to this repository; the settings are operator configuration in the git-ignored `infrastructure/docker/backup.env`
(names only here, never values):

| Variable | Meaning |
|---|---|
| `BACKUP_OFFSITE_REPO` | `sftp:user@host:/abs/path` or `sftp://user@host:port//abs/path` |
| `BACKUP_OFFSITE_PASSWORD_FILE` | the off-site repository password, a FILE, **different** from the local one (refused when identical) |
| `BACKUP_OFFSITE_KEY_FILE` | SSH private key, mode 600 |
| `BACKUP_OFFSITE_KNOWN_HOSTS` | known_hosts file holding the remote host key (pinned: `StrictHostKeyChecking=yes`, `BatchMode`) |
| `BACKUP_OFFSITE_TIMEOUT_SECONDS` | optional limit PER STEP: each off-site container (copy, snapshot lookup, check, init, pull) gets this long, so a run can take up to three times it; default 21600 (6 h), 1 to 172800; a longer one is killed and the run fails at stage `offsite` |
| `BACKUP_HEARTBEAT_URL` | optional https URL pinged by the host with curl after a successful run (a secret: sent to curl on stdin, never printed) |

Set up: create the key pair and the remote account yourself; get the host key with `ssh-keyscan -t ed25519 <host>` and **verify its
fingerprint out of band** before trusting the file; generate the off-site password (`openssl rand -hex 32 > file; chmod 600 file`); then
`bash scripts/backup.sh offsite-init`. A run copies after the local check with `bash scripts/backup.sh --offsite` (add `--prune` for local
retention). After the copy it requires the new snapshot to be present in the remote repository and runs `restic check` there; any failure
fails the run at stage `offsite` (the local snapshot stays) and no heartbeat is sent. Without `--offsite` nothing off-site is touched.

How it is built: the `offsite` compose service (profile `offsite`) is the only backup service with a network. It has no application
volume, no database access and no Docker socket; the local repository is mounted **read-only**; keys and passwords are read-only files;
all the usual hardening (uid 1000, `cap_drop: ALL`, read-only root, `no-new-privileges`) applies, plus a read-only passwd file
(`infrastructure/docker/offsite-passwd`) because ssh refuses to run for a uid without a passwd entry. `check-compose.sh` encodes these as
invariants and the mutation test has five more cases for them. Every off-site restic call uses `--no-lock`: the local repository is
read-only (a lock write retried for hours in the first drill) and an append-only remote key cannot delete the lock files it creates.

**What is and is not hidden.** The repository URL, user and host are scrubbed from every restic and ssh message the scripts show, and are never in a docker argument or state file. They ARE in the off-site container's environment (`RESTIC_REPOSITORY`, so `docker inspect` shows them) because restic has no file-based option for the URL; the same user can read `backup.env` anyway, so treat the URL as host-visible and the password, key and heartbeat URL as the secrets. The `offsite` container uses the default bridge network, so it can reach anything the host can (LAN, metadata addresses), not only the SFTP host; restricting that needs host firewall rules (Linux, H01) and is not built. It also holds the local Restic password and the SSH key while it runs.

**What SFTP cannot give you.** There is no provider-side deletion protection (no object lock) and no real append-only mode. Mitigations,
in order of strength: (1) the remote host snapshots the repository directory on its own schedule (ZFS/btrfs snapshots, or hard-linked
rotating copies) with credentials the backup host does not have; (2) the SSH key is restricted on the remote (a dedicated account, no
shell, `ForceCommand internal-sftp`, a `ChrootDirectory`, no forwarding); (3) the backup host never prunes the remote: `--prune` only
applies to the LOCAL repository, and remote retention is a manual step with a separate admin key kept off the backup host. A compromised
backup host holding the key can still delete or overwrite the remote repository unless (1) exists. Not verified here (no real remote).

**Recovery on a new host.** (1) Install Docker and this repository's checkout. (2) Restore the custody bundle
(`custody.sh restore`) and put `stack.env` at `infrastructure/docker/stack.env`. (3) Write a `backup.env` with the `BACKUP_OFFSITE_*` names
and files from the bundle. (4) `bash scripts/backup.sh offsite-pull /new/empty/dir` initialises a new local repository from the off-site
one and copies every snapshot. (5) `BACKUP_REPO_DIR=/new/empty/dir BACKUP_PASSWORD_FILE=<the off-site password file> bash scripts/restore.sh latest --target mm-restore-<name>`
(the pulled repository uses the off-site password). Step 5 restores into a throwaway project; promoting it to the live stack on the new
host is the existing rollback procedure below. The drill below covers steps 4 and 5 against a real SFTP server.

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
migration or the start after it fails. The recovery mode that follows a restore is scripted (task H03, next section); replacing the live data stays manual.

## Recovery mode (task H03, requirements R30/N06/N08/N16, journey J6)

After a restore the app must not touch a marketplace until the owner has seen what happened while the data was gone (a sale on Etsy or eBay that the restored database does not know would be double sold, a listing it thinks is live may be gone). Recovery mode is that gate.

- **The setting.** `recovery.mode` is `{ "active": true, "since": "<iso>" }` (one per workspace). The banner shows "Recovery mode is on". It is read in the database package (`packages/db/src/recovery.ts`) and is **fail safe**: an absent row is off, `{active:false}` is off, and anything else (a damaged value) is ON.
- **What is held.** Every write to a marketplace goes through two worker handlers (listing commands: publish, update, delist; quantity sync). Each asks `holdIfRecovery` twice: right after claiming the command and again just before the write. While recovery mode is on the claim is given back **without spending an attempt**, nothing is sent, the same job is queued again five minutes later and the command stays `pending` (shown as pending in Automation; the stale-sync alert is about order reads, which keep running) (not failed, not uncertain). Held commands run by themselves after the resume. A failed read of the setting throws (the job retries): no answer is never "writes allowed".
- **What is not held.** Reads: the order poll, the reconciliation, the health checks. They are how recovery finds out what happened. Also not held: Telegram, the AI fixtures, the token refresh (it writes only to the provider's token endpoint; a restored refresh token may already be spent, which shows as a reconnect request, never as a listing change), and the web app: the owner can still request commands, they queue behind the hold. Nothing here is relisted by itself.
- **Turning it on.** `restore.sh` switches it on in every restored copy before the copy's worker starts (it runs the worker image's own `dist/recovery.js restart`, audited), and checks it afterwards. `restart` resets the start time to the database clock: a backup taken while recovery was already on carries the OLD start time, and without the reset every scan after it would count as done. For the live stack, after you have moved a restored database into place: `bash scripts/recovery.sh restart` (`on` is the idempotent form that keeps the first start time, for switching it on by hand).
- **The J6 procedure** (host loss): restore database, files and credentials into a clean environment (above and *Key custody*); the stack comes up in recovery mode; `bash scripts/recovery.sh fetch` queues the order fetch (the poller starts from its stored watermark minus the overlap, so it reads everything newer than the backup) and a reconciliation per connected account; `status` shows progress; resolve or ignore every open reconciliation difference; `bash scripts/recovery.sh resume --confirm`.
- **The resume gate** (`resumeRecovery`, one transaction under an advisory lock): refused unless (1) for every connected account whose stored capabilities do not say its provider cannot list orders (missing or unknown capabilities need the scan), an order scan **finished after recovery began**, (2) for every connected account a reconciliation **finished after recovery began and ended `ok`** (or `list_unsupported`), (3) no reconciliation difference is open, and (4) the owner passed `--confirm` (never implied). A refusal prints counts and fixed words only. A resume writes one audit event (`recovery.resume`, counts only). Withdrawing a sold-but-still-listed item is the normal delist command, held until the resume: the confirmation IS the approval to withdraw.
- **Limits, stated plainly.** A write already past its second check when you run `on` completes (a window of milliseconds; after a restore this cannot happen because the restore switches it on before the worker starts). A scan or reconciliation that started before `on` and finished after it counts as done (it read the remote before recovery began): on a live stack run `fetch` after `on` and wait for a second round. The audit actor of start and resume is `system` (no operator name): `--confirm` on the host is the only gate, so Docker access to the host is the trust boundary. The `recovery.sh` container is the worker's (its environment and volumes), as for `migrate`. The scripts and the drill are Docker Compose only; on Railway the same `dist/recovery.js` is in the worker image but was not drilled. If the process dies between giving a claim back and queueing the next job, Graphile retries the job and it is held again. The hold is checked per attempt, so a held command waits up to five minutes after the resume. Only accounts whose capabilities say they cannot list orders are exempt from the order scan. The `since` start time is the clock of the machine that ran `on`; the order scan time comes from the worker's clock and the reconciliation time from the database's. On one host they agree; a clock that is wrong by minutes could let a scan from just before `on` count, or hide one just after it. The mock provider is the only provider the whole flow ran against (no real seller sign-in exists yet: `docs/provider-verification.md`).
- **Tests.** `packages/db/test/recovery.test.ts` (real PostgreSQL), `apps/worker/test/recovery-hold.test.ts` (held publish, update, delist and quantity, the last-moment check, interrupted attempts, fail-safe, reads still run, the commands, the whole J6 flow on the mock with zero write calls while off and no duplicated listing) and `apps/worker/test/recovery-guard.test.ts` (no new code path may write to a marketplace without asking the hold). The Docker drill (`scripts/backup-smoke.sh`) checks the restored copy is ON, that `recovery.js status` reports it and that a resume without `--confirm` is refused.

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
30 2 * * *  cd <repo> && bash scripts/backup.sh run --quiesce --prune --offsite
0 4 * * 0   cd <repo> && bash scripts/backup.sh run --deep-check
```

The monthly isolated restore stays manual (`restore.sh`). The hourly and nightly lines are not yet proven unattended: `--quiesce`
stops web and worker for the duration, so pick times accordingly (unverified).

## What is NOT done or NOT verified, and who owns it

| Gap | Owner |
|---|---|
| Off-site: built and drilled against a LOCAL SFTP container only. Not run against the owner's real remote; remote-side protection (snapshots, restricted key, remote retention) is the owner's setup and unverified. | owner (H02 follow-up) |
| Heartbeat: the ping is built and tested with a curl shim; no real monitoring endpoint was used | owner |
| Custody bundle: built and tested with fake values; the owner must run it once on the real stack.env and store the bundle and its passphrase | owner |
| A scripted replacement of the LIVE database and volume (destructive, approval-gated). Recovery mode, the order fetch, the reconciliation and the explicit resume ARE built and drilled on test data and the mock provider (H03); none of it ran against a real marketplace | owner (live replacement); a real marketplace needs a seller sign-in first (E06) |
| Backup status for the app (R30, `/backups` page): only `temp/backup-state/backups.jsonl` exists | OPS02 Settings and backup UI (OPS01 for job/alert history) |
| Scheduler (hourly/nightly/weekly/monthly): crontab lines are an example only | OPS01 / owner |
| Linux and Intel hosts, uid 1000 ownership of the bind mounts, `host.docker.internal` in the smoke on Linux | H01 (not run there: no Linux host) |
| `--deep-check` at scale, RPO/RTO measured on real data volume (the drills used a handful of rows and four small files) | owner |
| Off-site timeout: `BACKUP_OFFSITE_TIMEOUT_SECONDS` (default 21600, 1 to 172800) kills one off-site container that outlives it and fails the run at stage `offsite`; tested offline with a hanging shim, not against a real stalled network | owner (set a value that fits the real upload size) |

## Drills

### Off-site drill (`SMOKE_OFFSITE=1 bash scripts/backup-smoke.sh`), 2026-12-08 (task H02)

The smoke script also starts a local SFTP server container (`atmoz/sftp:alpine`, pulled because it was not present; test fixture only),
creates an off-site repository on it with a generated key, host key and password, runs `backup.sh --offsite`, pulls the repository into a
NEW directory with `offsite-pull`, and restores FROM THAT COPY with the off-site password. **All passed.** Evidence: the off-site copy was
made, its snapshot found remotely and `restic check` ran there; the state line says `offsite: yes`; neither password appeared in any
output or state file; `RESTORE VERIFIED` from the pulled repository with the same row counts, migration state, app-role and reconcile
results as the local restore. Not covered: a real remote host, remote-side protection, network failure mid-copy, Linux.
Found by the drill: `restic copy` locked the read-only local repository and retried for hours (fixed with `--no-lock`); ssh failed for
uid 1000 (fixed with the read-only passwd file); the first SFTP volume was root-owned (smoke fixture).

### Recovery drill (`bash scripts/backup-smoke.sh`), 2026-12-31 (task H03)

On Apple Silicon macOS, Docker Desktop, native arm64, **test data only** (1 product, 2 images, 4 files, 1 stale locked job, no marketplace account). Exit 0, "backup-smoke: all passed". New evidence: the restored copy came up in recovery mode (`recovery mode is ON in the restored copy`, set by the worker image's `recovery.js on` before its worker started), `recovery.js status` inside the copy reported `ON (external writes are off)`, and `recovery.js resume` without `--confirm` was refused with exit 1. Measured on this machine, on this tiny data set: the last backup finished 1 s before the simulated loss (this drill's RPO window) and `restore.sh` took 32 s end to end (this drill's RTO, including the checks). **These numbers say nothing about real data volume**: the targets (hourly RPO, 2 h RTO, requirement N08) are NOT proven. The fetch and reconcile steps of J6 ran only in the worker tests against the mock provider (`apps/worker/test/recovery-hold.test.ts`), not in this Docker drill (no marketplace account exists in it).

### New-host drill: backup on arm64, restore as linux/amd64, 2026-12-28 (task H02 follow-up)

`SMOKE_NEW_HOST_PLATFORM=linux/amd64 bash scripts/backup-smoke.sh` (this Mac is Apple Silicon, so amd64 is **emulated**; it proves the dump, the
Restic repository, the storage files and the credential bundle are architecture independent, not that a real Intel or Linux host behaves the same).
All checks passed, exit 0: the custody bundle was exported from the source files and restored into a NEW directory (stack.env, backup.env and
the Restic password identical byte for byte, no secret printed); the Postgres and Restic base images were pulled for `linux/amd64` and the migrate and
worker images rebuilt for it; the backup made natively on arm64 was restored with ONLY the custody-restored files under
`DOCKER_DEFAULT_PLATFORM=linux/amd64` (the repository directory is the one the first backup wrote, standing for a pulled off-site copy): RESTORE VERIFIED, the restored database reported `x86_64` (`restore.sh` now prints it), the app role
authenticated, the stale lock was released, and the storage reconcile found 3 rows, 4 files and 1 orphan (reported, never deleted). Nothing was left
behind (no `mm-bsmoke`/`mm-restore` image, container or volume); the amd64 base-image variants stay in the local image store next to the arm64 ones.
The drill refuses to run unless Docker uses the containerd image store (with the classic store a platform pull would move the live stack's image tags). Not covered: a real Linux host (uid 1000 bind mounts), real data volume, the restore of the off-site copy on another architecture.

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
