// Registry of PostgreSQL advisory lock keys used by this repository. Keep every key here so two features never pick the same number.
// Lock families that are NOT in this file (their values must not change):
//  - packages/db/src/testing.ts `PREPARE_LOCK_KEY` 7_403_002 (test database preparation, session lock on an admin connection).
//  - packages/db/src/migrations.ts: the migration runner's lock (`runMigrations`, serialises concurrent migrators).
//  - apps/worker: the single-instance session lock on a dedicated connection (key derived from the database password; see docs/worker.md).
//  - graphile-worker's own internal locks (managed by the library).
export const ADVISORY_LOCKS = {
  /** `ensureWorkspaceForOwner`: serialises the first creation of the workspace and owner membership (transaction-level). */
  ensureWorkspace: 7_403_101,
  /** `mirrorClerkUser` (task H12): serialises creating or linking a local user for a Clerk user and its workspace membership (transaction-level). */
  clerkMirror: 7_403_141,
  /** Telegram grouping (C02): serialises one chat's incoming messages and commands (transaction-level, second key = hash of workspace and chat). */
  telegramChat: 7_403_131,
  /** Telegram ingress (C01): serialises the persist-and-advance-offset transaction of the poller (transaction-level, single bigint key). The one-poller rule itself is the worker's single-instance lock. */
  telegramPoller: 7_403_132,
} as const
