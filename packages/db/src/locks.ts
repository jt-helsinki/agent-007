// Registry of PostgreSQL advisory lock keys used by this repository. Keep every key here so two features never pick the same number.
// Lock families that are NOT in this file (their values must not change):
//  - packages/db/src/testing.ts `PREPARE_LOCK_KEY` 7_403_002 (test database preparation, session lock on an admin connection).
//  - packages/db/src/migrations.ts: the migration runner's lock (`runMigrations`, serialises concurrent migrators).
//  - apps/worker: the single-instance session lock on a dedicated connection (key derived from the database password; see docs/worker.md).
//  - graphile-worker's own internal locks (managed by the library).
export const ADVISORY_LOCKS = {
  /** `ensureWorkspaceForOwner`: serialises the first creation of the workspace and owner membership (transaction-level). */
  ensureWorkspace: 7_403_101,
  /** Telegram grouping (C02): serialises one chat's incoming messages and commands (transaction-level, second key = hash of workspace and chat). */
  telegramChat: 7_403_131,
} as const
