# Worker (task I04)

Graphile Worker on PostgreSQL (decision #5, A05), one process of its own (A01). Code: `apps/worker` (process, handlers), `packages/db/src/jobs` (catalogue, `enqueueJob`, ledger, reconciliation, recovery, heartbeat). Rules and commands are summarised in `AGENTS.md` (*Worker*); this file holds the research behind them.

## Contract

- **At-least-once.** A job runs again after a failed attempt, after a crash and after a forced shutdown. Every handler must be idempotent. A thrown error means "retry later with backoff".
- **One handoff mechanism.** `enqueueJob(tx, ...)` calls Graphile's SQL `graphile_worker.add_job` and inserts the `job_records` row on the CALLER'S transaction: commit makes both visible, rollback removes both, so a job exists if and only if its ledger row does. The `outbox` table is not used (kept, unused).
- **Ledger.** `job_records` is the application history (Graphile deletes finished jobs). The worker updates it before telling Graphile the outcome (`queued -> running -> succeeded`, a failed attempt goes back to `queued` with `run_at` = next attempt, the last one is `failed`). `reconcileJobLedger` repairs differences in both directions after a crash.
- **Payloads are database ids and small scalars.** Flat object, at most 1 KiB, key pattern allowlist, an exact case-insensitive deny-list of secret key names (password, token, accessToken, refreshToken, secret, apiKey, authorization, cookie, credential, privateKey; `imageId`, `fileId` stay fine), no opaque strings; each task also has a strict Zod schema (`TASKS` in `packages/db/src/jobs/catalogue.ts`). Unknown tasks and bad payloads are refused before anything is written.
- **Priority** (Graphile runs the SMALLEST number first): `critical` -10 (delist, quantity sync), `normal` 0, `low` 10 (reports, housekeeping). Equal priority runs by `run_at`.
- **Retries.** `maxAttempts` per task (default 3 to 5 in the catalogue, override 1 to 25). Backoff is Graphile's `exp(least(attempts, 10))` seconds: 2.7 s, 7.4 s, 20 s, 55 s, 2.5 min, 6.7 min, 18 min, 50 min, 2.3 h, then about 6.1 h each. Tests assert attempts 1 to 3 and the cap (attempt 11 waits exp(10) s), and that the ledger `run_at` matches the queue's within a second. After the last attempt the ledger row is `failed`; Graphile keeps the exhausted job (never run again).
- **`jobKey`** (stored as `<task>:<key>`, convention `<task>:<operation key>` with a domain idempotency key, up to 255 characters of `A-Za-z0-9._:/%~-`): while a PENDING job with the key exists, a new enqueue updates it (payload, priority, run time, attempts reset), so at most one pending job per key. If that job is RUNNING, or PERMANENTLY FAILED, `replace` leaves it as it is, clears its key and schedules a NEW job (verified in 0.18's `add_jobs`; the old failed job is not revived). `keyMode`: `replace` (default), `preserve_run_at` (keeps `run_at` only while the existing job has `attempts = 0`: a job in backoff takes the new `run_at`; the review expected otherwise, the SQL and the test say this), `unsafe_dedupe` (any job with the key, running or failed, wins and the new request is dropped). Never rely on the key for mutual exclusion; use a `queueName` and idempotent handlers.
- **Queue names.** Convention `acct:<accountId>`: one marketplace account's jobs run one at a time (tested with concurrency 3). Low cardinality only.
- **Retry patterns.** Throw `NonRetryableError` (`@marketplace/db`) when retrying cannot help: the ledger row is `failed` after that attempt and the job is completed. An invalid payload and an unknown task are final the same way. A rate limit is not an error to retry blindly: finish the job and enqueue a follow-up with `runAt` and the same `jobKey`. Payload evolution: additive OPTIONAL keys only (old queued jobs must still parse); a breaking change is a new task name.
- **Schedules** (reports, sync polls) are application schedules that enqueue ordinary jobs, not Graphile's crontab (`parsedCronItems: []`). One worker PROCESS TYPE only: do not add a second worker service with a different registry; Graphile only fetches registered tasks, and the single-instance lock assumes one.
- **Database limits apply to handlers.** `statement_timeout` is 30 s and `idle_in_transaction_session_timeout` 60 s for the app role (`ensureAppRole`): a long query must `SET LOCAL statement_timeout` inside its own transaction.
- **Test aids.** `system.sleep` (at most 60 s) and `system.fail_n_times` exist only when `WORKER_ENABLE_TEST_TASKS=1` (tests set it; compose and production never do, a stack check asserts it); `enqueueJob` refuses them otherwise. Production has `system.ping` only.
- **Unknown tasks.** At startup each task identifier already in the queue that this worker does not register gets a fallback that fails it in one attempt (ledgered as `job_type = unknown`). A job with an unknown name added AFTER start is picked up only after the next restart. Adopted ledger rows never copy an arbitrary identifier.
- **Retention** of finished ledger rows and exhausted Graphile jobs is H04, not built here.
- **One replica.** The process holds a session advisory lock on a DEDICATED `pg.Client` (TCP keep-alive, not a pool member); a second worker exits 1, and if that connection errors or ends (network drop, `pg_terminate_backend`) the worker stops and exits 1 (tested). The key is a hash of a label and the database password from `DATABASE_URL`, so unrelated applications on the cluster do not collide with it. Residual risk: anything connecting as the SAME role (web shares it) can compute the key or hold any advisory lock; separate roles are a recorded follow-up. The wait for the lock defaults to 45 s (`WORKER_LOCK_WAIT_MS`). The crash recovery below is only safe because of the lock.
- **Never imports auth.** A guard test fails on any import of `better-auth`, `apps/web` or the auth module under `apps/worker` and the packages it bundles; the worker needs no `BETTER_AUTH_*` variable.

## Tasks and schedules

| Task | Payload | Attempts | Notes |
|---|---|---|---|
| `system.ping` | `{ note? }` | 3 | Liveness probe. |
| `media.download_file` (C03) | `{ workspaceId, fileRowId }` | 8 (`low` priority, queue `media:download`) | Telegram file -> private original + `pending` image row. `docs/storage.md`, *Media pipeline*. |
| `media.derive_image` (C03) | `{ workspaceId, imageId }` | 5 | Thumbnail and web variant in a worker thread; named queue `media:derive` (one at a time). |
| `storage.sweep_tmp` (C03) | `{}` | 3 | Removes stale `tmp/*.part` (older than 1 h) and reschedules itself. |
| `storage.report_orphans` (C03) | `{ olderThanMs >= 1 h }` | 2 | Report only (counts and bytes in the log); never deletes; not scheduled. |

`system.sleep` and `system.fail_n_times` are test aids (see above).

**Application schedule: tmp sweep every 6 hours.** The worker seeds the chain at start (`ensureSweepScheduled`: `enqueueJob` with jobKey `sweep`, key mode `preserve_run_at`, first run one minute later) whenever `STORAGE_ROOT` is set and the workspace exists (before the owner exists the heartbeat tick retries). A seed never pushes a pending run out or doubles it (one job per key). Each run FIRST enqueues the next run (`now + 6 h`, same jobKey, `replace`, so a RUNNING job's key is cleared and a new job is created) and then sweeps: a failing sweep retries the sweep, never breaks the chain. If the chain were ever lost (a job failed permanently), the next worker start schedules a new job (an exhausted job's key is cleared by `replace`, verified in the I04 notes above).

**Queue names.** A named queue runs its jobs one at a time (low cardinality only).

| Queue | Jobs | Owner |
|---|---|---|
| `acct:<accountId>` | one marketplace account's calls | marketplace tasks |
| `tg:<hash>` | one Telegram chat's grouping/finalisation jobs | C02 (reserved here; hash, never a chat id) |
| `media:download` | `media.download_file`, priority `low` | C03 |
| `media:derive` | `media.derive_image` | C03 |

**Known gap: whole-process out-of-memory kill.** If the container's OOM killer ends the worker during a derivation, the attempt is counted, the locks are released at the next start (above) and the job retries; nothing else is lost. A job that vanished with a restored database is found only by `reconcileStrandedMedia` (`packages/db`), which OPS01 should call on a schedule and after a restore. The thread's own heap limit and the per-format pixel caps keep this unlikely (docs/storage.md, Memory).

**Media services.** Handlers get `context.services` (`storage`, `telegramFiles`, `derive`, `sweepTmp`), built once in `startWorker` from `STORAGE_ROOT`; tests substitute them. Until C01 supplies the real client, `telegramFiles` is `unconfiguredTelegramFileClient` (`configured: false`): the download job does NOT fail or use an attempt; it finishes, leaves the file row untouched and enqueues itself again 1 h later with the same jobKey (a scrubbed log line says so). The derivation thread needs its own build entry: `vite.config.ts` has two inputs (`index`, `derive-thread`) and `@jsquash/*` are production dependencies of the worker (WebAssembly codecs read from `node_modules` at run time; the IJG/BSD attribution notices asked for in the I03 review are still an open item for H01, not done here). The worker `mem_limit` is 768m and `WORKER_CONCURRENCY` is clamped to 1 to 4 (default 2): the budget assumes at most one download buffer and one derivation at a time (the serial queues below).

## Crash recovery (the 4-hour lock)

Verified in the graphile-worker 0.18.0 source (`dist/sql/resetLockedAt.js`) and its docs (*Administrative functions*): a job locked by a worker that dies stays locked for 4 hours, hard-coded in SQL and NOT configurable. `minResetLockedInterval`/`maxResetLockedInterval` (default 8 to 10 minutes) only set how often Graphile sweeps for locks older than 4 hours. The documented remedy is `graphile_worker.force_unlock_workers(...)` once you know the worker is dead.

So on startup the worker takes the advisory lock (proof that no other worker is alive), releases every lock found in the queue, and reconciles the ledger. A crashed job therefore runs again as soon as the replacement starts (tested with a real SIGKILL). Production value of Graphile's own timeout: 4 hours (unchanged, and only a fallback now). A crash still counts as an attempt. A forced shutdown (jobs ignoring the stop request past `WORKER_SHUTDOWN_TIMEOUT_MS`, default 20 s; Docker `stop_grace_period` 30 s) releases its locks the same way.

## Schema ownership and privileges

`graphile_worker` is not a drizzle migration. graphile-worker ships and versions its own SQL migrations (`graphile_worker.migrations`), applied by `installGraphileSchema` (packages/db/src/graphile.ts) with the OWNER connection: in `migrate.ts` (the migrate service and `pnpm db:migrate`) after the drizzle migrations and before `ensureAppRole`, and in the test setup. **Upgrading:** STOP the worker, run `pnpm db:migrate` (additive), then start the new worker image (Graphile's migration 11 refuses while locked jobs exist; an old worker must never run against a newer schema). A committed schema snapshot per graphile-worker version (`packages/db/test/graphile-schema.snapshot.json`) fails the tests until a new version's schema has been reviewed; never run an older worker against a newer schema (it refuses on a breaking migration).

Graphile ENABLES row level security on its tables and ships no policy, so grants alone are not enough (verified: `add_job` as another role fails with "violates row-level security policy"; its docs also say it expects to run as the owner and suggest SECURITY DEFINER wrappers for `add_job`, which would not help the worker's own queries). `ensureAppRole` therefore grants the app role, per schema in `APP_SCHEMAS` (`public`, `graphile_worker`): USAGE; SELECT, INSERT, UPDATE, DELETE on tables and views (SELECT only on `graphile_worker.migrations`); sequences USAGE and SELECT; EXECUTE on the schema's functions; default privileges for later owner-created objects; and one all-rows policy `<role>_access` on each RLS table. Never CREATE on the schema, TRUNCATE, REFERENCES, TRIGGER or ownership. Policies are not covered by default privileges: re-run `ensureAppRole` (the migrate service does) after a Graphile upgrade. Limits: web and worker share the role, so web could also write Graphile's tables; and the tables are an internal interface of Graphile, which documents only `add_job`, the administrative functions and the `jobs` view.

The test database deliberately has the schema installed but outside the drift fingerprint (`schemaFingerprint` covers `public` only); `truncateAllPublicTables` stays public-only and `truncateGraphileTables` empties the job tables between runs.

## Image layout (bundle)

`pnpm deploy --prod` puts workspace packages under `node_modules`, where Node refuses to strip types, so the F03 `node src/index.ts` cannot import `@marketplace/db`. Chosen: bundle the worker with the Vite already in the repo (`apps/worker/vite.config.ts`, output `dist/index.js`), inlining `@marketplace/db` and `@marketplace/domain` and keeping `pg`, `graphile-worker`, `drizzle-orm` and `zod` external. The workspace packages are `devDependencies` of the worker (build only), so the image holds the bundle (`index.js`, `derive-thread.js` and a shared chunk under `assets/`, C03) and the production dependencies (`pg`, `graphile-worker`, `drizzle-orm`, `zod` and, since C03, the three `@jsquash/*` codecs) and nothing else. Rejected: keeping the repo layout in the image (large, ships web and auth code) and building the packages to JavaScript (a second build pipeline). `scripts/check-compose.sh` asserts the image runs `node dist/index.js` and has no auth code or variables; a worker test builds and runs the bundle.

## Verified and not verified

Verified (read from the installed 0.18.0 package and worker.graphile.org docs, and exercised by tests on PostgreSQL 17 here; the idempotency test proves REDELIVERY only, that a repeated run is possible and the handler pattern copes, not that every future handler is idempotent):

- Latest stable is 0.18.0 (npm `latest`); MIT; `engines.node >= 22.18`; pg `^8.11.3` (one pg 8.23.1 is shared); no install, preinstall or postinstall script in it or any of its transitive dependencies (every installed package.json was scanned; only the already-denied esbuild has one) (nothing to approve in `pnpm-workspace.yaml`); it is an ES module with its own types, which compile with TypeScript 7 (`skipLibCheck`).
- API used: `run` (options `pgPool`, `taskList`, `concurrency`, `pollInterval`, `noHandleSignals`, `gracefulShutdownAbortTimeout`, `parsedCronItems`, `logger`), `runMigrations`, `Runner.stop`/`kill`. SQL: `add_job(identifier, payload, queue_name, run_at, max_attempts, job_key, priority, flags, job_key_mode)`, `reschedule_jobs`, `complete_jobs`, `force_unlock_workers`, the `jobs` view (no payload column). `locked_by` holds the worker POOL id, not a per-worker id.
- Defaults: `max_attempts` 25, priority 0 (ascending), poll 2 s, backoff formula above, `job_key` replace semantics including the locked-job case.
- Running on Node 26.13.1 and TypeScript 7.0.2, as a non-owner role with the grants above, with crash, retry, priority and shutdown tests.

Not verified: behaviour behind a connection pooler (none is used); Linux and Intel (one arm64 macOS machine, H01); long-running load or many jobs (a handful per test); Graphile minor upgrades (policies and grants are re-applied by the migrate service but only 0.18.0 was run); `useNodeTime`, cron schedules and batch jobs (unused); the behaviour of `Runner.kill` after `stop` (it did not release a hung job, so the worker releases its locks itself).

## Telegram finalisation task (task C02)

Catalogue entry `telegram.finalise_submission` (payload `{workspaceId, submissionId}`, ids only; normal priority, 5 attempts), handler `apps/worker/src/tasks/telegram-finalise-submission.ts`. It is the persisted completion timer: enqueued with `jobKey` = the submission id and `run_at` = `quiet_until`. Because Graphile does not stop or replace a RUNNING job (a new part then adds a second, pending job), the handler re-checks the submission under a row lock: an early or stale run re-arms the timer, a repeat is `already_created`. See `docs/telegram-grouping.md`.
