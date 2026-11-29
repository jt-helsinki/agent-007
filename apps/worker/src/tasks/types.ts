import type { Db, TaskName, TaskPayload } from '@marketplace/db'
import type { WorkerServices } from '../media/services.ts'

/** What a handler receives besides its payload. A handler talks to the database through `db` (the worker's bounded pool). */
export type TaskContext = {
  db: Db
  /** Graphile's job id. */
  jobId: string
  /** 1 on the first run; counts every started attempt, including one a crash cut short. */
  attempt: number
  maxAttempts: number
  /** Storage, the Telegram file client and the derivation thread (task C03); tests substitute them. */
  services: WorkerServices
  /** The ledger row's correlation id (the request or sale that caused the job), also in this job's log lines. */
  correlationId: string | null
  /** Aborted shortly before a graceful shutdown's time bound ends: stop early and throw, the job is retried. */
  abortSignal: AbortSignal
  /** A short status line (no payload, no secrets). */
  log: (message: string) => void
}

/**
 * Handlers are AT-LEAST-ONCE: Graphile runs a job again after a failure, after a crash and after a forced shutdown, and an attempt that
 * finished its side effect but not its bookkeeping runs twice. A handler must be IDEMPOTENT: check the database state or use an
 * idempotency key before acting, and make a repeat a no-op. A thrown error means "retry later with backoff"; throw `NonRetryableError` (from @marketplace/db) when retrying cannot help: the ledger row is failed and the job is completed.
 */
export type TaskHandler<T extends TaskName> = (payload: TaskPayload<T>, context: TaskContext) => Promise<void>

/** One handler per catalogue task: a missing or extra entry is a type error (and a test failure). */
export type TaskHandlers = { [K in TaskName]: TaskHandler<K> }
