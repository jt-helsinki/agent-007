import { z } from 'zod'
import type { JobPriorityName } from './priority.ts'

// The task catalogue: every task name that may be enqueued, its payload schema and its retry/priority defaults. It lives here
// (not in apps/worker) because web enqueues too and `enqueueJob` must refuse an unknown task or a bad payload BEFORE anything is
// written. The handlers live in apps/worker/src/tasks and are typed against this catalogue (a task without a handler, or a
// handler without a catalogue entry, fails the type check and a test).
//
// DELIVERY CONTRACT: at-least-once. A job can run again after a crash, a forced shutdown or a retry, so every handler must be
// idempotent (check state or use an idempotency key before acting).
//
// PAYLOAD RULE: a payload carries database ids and small scalars ONLY, as a flat object. Never a blob, a file, a token or a
// credential: handlers read what they need from the database by id. `assertSafePayload` enforces the shape for every task.

export const MAX_PAYLOAD_BYTES = 1024
const MAX_STRING = 200
/** Key allowlist: lower camelCase, at most 32 characters (`listingId`, `ms`, `note`). */
const KEY_PATTERN = /^[a-z][a-zA-Z0-9]{0,31}$/
/** Exact (case-insensitive) names of keys that carry a secret; a key on this list is refused whatever the value looks like.
 * Exact names, not substrings, so `imageId`, `fileId` and `telegramFileId` stay allowed. */
const DENIED_KEYS: ReadonlySet<string> = new Set(
  ['password', 'token', 'accessToken', 'refreshToken', 'secret', 'apiKey', 'authorization', 'cookie', 'credential', 'privateKey'].map((k) => k.toLowerCase()),
)
/** Opaque or encoded material (keys, tokens, base64 blobs) is not an id or a small scalar. */
const OPAQUE_VALUE = /[A-Za-z0-9+/_=-]{60,}/

export class JobError extends Error {
  readonly code: 'unknown_task' | 'test_task_disabled' | 'invalid_payload' | 'invalid_options' | 'not_in_transaction'
  constructor(code: JobError['code'], message: string) {
    super(message)
    this.name = 'JobError'
    this.code = code
  }
}

/** Throws a `JobError('invalid_payload')` naming the offending KEY or rule, never the value. */
export function assertSafePayload(payload: unknown): asserts payload is Record<string, string | number | boolean | null> {
  const bad = (why: string): never => {
    throw new JobError('invalid_payload', `payload refused: ${why}`)
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) bad('must be a flat object')
  const entries = Object.entries(payload as Record<string, unknown>)
  if (entries.length > 12) bad('too many keys')
  for (const [key, value] of entries) {
    if (!KEY_PATTERN.test(key)) bad(`key "${key.slice(0, 40)}" does not match the allowed pattern`)
    if (DENIED_KEYS.has(key.toLowerCase())) bad(`key "${key}" is on the secret-key deny-list`)
    if (value === null || typeof value === 'boolean') continue
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) bad(`key "${key}" is not a finite number`)
      continue
    }
    if (typeof value !== 'string') bad(`key "${key}" must be a string, number, boolean or null`)
    const text = value as string
    if (text.length > MAX_STRING) bad(`key "${key}" is longer than ${MAX_STRING} characters`)
    if (OPAQUE_VALUE.test(text)) bad(`key "${key}" looks like opaque or encoded data`)
  }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PAYLOAD_BYTES) bad(`larger than ${MAX_PAYLOAD_BYTES} bytes`)
}

export type TaskDefinition<S extends z.ZodType = z.ZodType> = {
  /** Strict (unknown keys refused) object schema of the payload. */
  readonly schema: S
  /** Total tries including the first (Graphile `max_attempts`). Per-enqueue `maxAttempts` overrides it. */
  readonly maxAttempts: number
  /** Priority when the enqueue call names none. */
  readonly priority: JobPriorityName
  /** Test aids: registered by the worker and accepted by `enqueueJob` ONLY when WORKER_ENABLE_TEST_TASKS=1 (never in production). */
  readonly testOnly?: boolean
}

const task = <S extends z.ZodType>(definition: TaskDefinition<S>): TaskDefinition<S> => definition

/** A strict flat object; the schema itself refuses unknown keys. */
export const TASKS = {
  /** Liveness probe: proves enqueue, pickup, execution and the ledger end to end. No side effect. */
  'system.ping': task({ schema: z.object({ note: z.string().max(100).optional() }).strict(), maxAttempts: 3, priority: 'low' }),
  /** Test aid for retry, backoff and permanent failure: throws on the first `failures` attempts, then succeeds. */
  'system.fail_n_times': task({ schema: z.object({ failures: z.number().int().min(0).max(30) }).strict(), maxAttempts: 5, priority: 'low', testOnly: true }),
  /** Test aid for graceful shutdown and crash recovery: runs for `ms` milliseconds (stops early when the worker aborts). */
  'system.sleep': task({ schema: z.object({ ms: z.number().int().min(0).max(60_000) }).strict(), maxAttempts: 3, priority: 'low', testOnly: true }),
  // --- Telegram submission grouping (task C02) ---
  /** The persisted completion timer of a Telegram submission: creates the product exactly once. Ids only (never a caption or chat id). */
  'telegram.finalise_submission': task({ schema: z.object({ workspaceId: z.uuid(), submissionId: z.uuid() }).strict(), maxAttempts: 5, priority: 'normal' }),
  // --- Media pipeline (task C03): ids only, the bytes never travel through the queue. Worker handlers: apps/worker/src/tasks/media-*.ts, storage-*.ts.
  /** Downloads one Telegram file (a `telegram_files` row), validates it, stores the private original and links a `pending` product image. */
  'media.download_file': task({ schema: z.object({ workspaceId: z.uuid(), fileRowId: z.uuid() }).strict(), maxAttempts: 8, priority: 'low' }),
  /** Derives the thumbnail and web variants of one stored original (off the event loop, one at a time) and marks the image `uploaded` or `failed`. */
  'media.derive_image': task({ schema: z.object({ workspaceId: z.uuid(), imageId: z.uuid() }).strict(), maxAttempts: 5, priority: 'normal' }),
  /** Removes stale temp files of the storage root (every 6 hours, self-rescheduling application schedule; docs/worker.md). */
  'storage.sweep_tmp': task({ schema: z.object({}).strict(), maxAttempts: 3, priority: 'low' }),
  /** REPORT-ONLY listing of stored objects no database row refers to; `olderThanMs` (at least one hour) is required. Never deletes. */
  'storage.report_orphans': task({ schema: z.object({ olderThanMs: z.number().int().min(3_600_000).max(31_536_000_000) }).strict(), maxAttempts: 2, priority: 'low' }),
  /** Task H08 (decision #145): DELETES stored objects no database row refers to and that are older than `olderThanMs` (at least 1 h); daily, self-rescheduling. Refuses a run that would delete an implausible share. */
  'storage.delete_orphans': task({ schema: z.object({ olderThanMs: z.number().int().min(3_600_000).max(31_536_000_000) }).strict(), maxAttempts: 2, priority: 'low' }),
  // --- C06 notifications ---
  /** Sends one stored notification (ids only: the text is rendered at send time). Idempotent through the row's sent state. */
  'notifications.send': task({ schema: z.object({ workspaceId: z.uuid(), notificationId: z.uuid() }).strict(), maxAttempts: 6, priority: 'normal' }),
  // --- end C06 ---
  // --- AI provider (task C04) ---
  /** Serves one open regeneration request of a product: cache hit, or one provider call (fixture only for now), validated and stored. Ids only; the queue `ai:generate` runs one at a time. */
  'ai.generate_suggestions': task({ schema: z.object({ workspaceId: z.uuid(), productId: z.uuid() }).strict(), maxAttempts: 4, priority: 'normal' }),
  // --- end C04 ---
  // --- Listing commands (task M05): ids only. Each job carries out ONE operation intent (one listing on one account); the queue `acct:<accountId>` runs an account's jobs one at a time. Handlers: apps/worker/src/listings/.
  /** Publishes (creates or relists) the listing of an intent through the account's adapter. */
  'listing.publish': task({ schema: z.object({ workspaceId: z.uuid(), intentId: z.uuid() }).strict(), maxAttempts: 6, priority: 'normal' }),
  /** Updates an active listing to a newer approved revision. */
  'listing.update': task({ schema: z.object({ workspaceId: z.uuid(), intentId: z.uuid() }).strict(), maxAttempts: 6, priority: 'normal' }),
  /** Ends a listing. Critical: it is the remedy for an oversell. */
  'listing.delist': task({ schema: z.object({ workspaceId: z.uuid(), intentId: z.uuid() }).strict(), maxAttempts: 8, priority: 'critical' }),
  // --- end M05 ---
  // --- Delisting and quantity sync (task S03): ids only. `listing.sync_quantity` is an operation intent on the account queue like the M05 commands; the other two are self-rescheduling maintenance chains. Handlers: apps/worker/src/listings/.
  /** Sets the quantity one active listing offers (`listing.set_quantity`) to the available stock. Critical when it reduces the quantity (oversell protection). */
  'listing.sync_quantity': task({ schema: z.object({ workspaceId: z.uuid(), intentId: z.uuid() }).strict(), maxAttempts: 8, priority: 'normal' }),
  /** Every 10 minutes (self-rescheduling): requests a quantity sync for each active listing whose observed quantity differs from the available stock and has no open operation. */
  'listing.sync_pending_quantities': task({ schema: z.object({}).strict(), maxAttempts: 3, priority: 'low' }),
  /** Every 5 minutes (self-rescheduling): reads the remote state of intents stuck `uncertain` (an unknown outcome nobody follows up any more) and settles them. */
  'listing.reconcile_uncertain': task({ schema: z.object({}).strict(), maxAttempts: 3, priority: 'low' }),
  // --- end S03 ---
  // --- Account management (task M03): ids only; per-account jobs run on the queue `acct:<accountId>` with the listing commands. Handlers: apps/worker/src/accounts/.
  /** Refreshes the access token of one account through `auth.refresh` (one refresher at a time per account); a refused refresh marks the account `reauth_required` and never loops. */
  'account.refresh_credential': task({ schema: z.object({ workspaceId: z.uuid(), accountId: z.uuid() }).strict(), maxAttempts: 4, priority: 'normal' }),
  /** Checks one account's connection through the adapter's `auth.health` and stores the result. Also queued by the owner's "check now". */
  'account.check_health': task({ schema: z.object({ workspaceId: z.uuid(), accountId: z.uuid() }).strict(), maxAttempts: 3, priority: 'normal' }),
  /** Periodic account upkeep (every 30 minutes, self-rescheduling): queues refreshes and health checks, re-encrypts credentials under the current key, purges stale attempts and orphans. */
  'account.maintenance': task({ schema: z.object({}).strict(), maxAttempts: 3, priority: 'low' }),
  // --- end M03 ---
  // --- Order ingestion (task S01): ids only. One poll per connected, enabled account on the queue `orders:<accountId>` (serial per account, apart from the listing commands so a poll never delays a delist). Handlers: apps/worker/src/orders/.
  /** Polls one account's orders through `orders.list` (cursor with overlap, bounded pages per run) and ingests them. Self-continues when the page cap is hit and reschedules itself on a rate limit. */
  'orders.poll_account': task({ schema: z.object({ workspaceId: z.uuid(), accountId: z.uuid() }).strict(), maxAttempts: 3, priority: 'normal' }),
  /** Order polling upkeep (every 2 minutes by default, self-rescheduling): queues one poll per enabled, connected, orders-capable account. Seeded at start. */
  'orders.schedule': task({ schema: z.object({}).strict(), maxAttempts: 3, priority: 'low' }),
  // --- end S01 ---
  // --- Reconciliation (task S04): ids only. Per-account runs use the queue `recon:<accountId>` (NOT the command queue: a long read must never hold a delist back). Handlers: apps/worker/src/reconcile/.
  /** Compares one account's remote listings with the local ones and records differences (never writes to the provider or to listing content). */
  'listing.reconcile_account': task({ schema: z.object({ workspaceId: z.uuid(), accountId: z.uuid() }).strict(), maxAttempts: 4, priority: 'low' }),
  /** Hourly, self-rescheduling: queues one `listing.reconcile_account` for each enabled, connected account. */
  'listing.reconcile_schedule': task({ schema: z.object({}).strict(), maxAttempts: 3, priority: 'low' }),
  // --- end S04 ---
  // --- Report exports (task RPT03): ids only (the validated scope lives in the `report_exports` row). Queue `reports:export` runs one at a time (memory). Handlers: apps/worker/src/exports/.
  /** Re-runs the stored scope through `runReport`, writes the CSV, XLSX or PDF file to private storage and marks the export `ready` (or `failed` with a fixed code). Idempotent by the export row. */
  'reports.generate_export': task({ schema: z.object({ workspaceId: z.uuid(), exportId: z.uuid() }).strict(), maxAttempts: 4, priority: 'low' }),
  /** Hourly, self-rescheduling: deletes the files of expired exports and marks the rows `expired`; marks exports stuck in requested or generating `failed` (`timed_out`). */
  'reports.sweep_exports': task({ schema: z.object({}).strict(), maxAttempts: 3, priority: 'low' }),
  // --- Saved and scheduled reports (task RPT04)
  /** Every 5 minutes, self-rescheduling (rescheduled FIRST): starts the due schedules (one `report_exports` row each, see `runDueSavedReports`) and prunes old run links. Queue-less; idempotent by (saved report, scheduled instant). */
  'reports.run_schedules': task({ schema: z.object({}).strict(), maxAttempts: 3, priority: 'low' }),
  // --- end RPT03, RPT04 ---
} as const satisfies Record<string, TaskDefinition>

export type TaskName = keyof typeof TASKS
export type TaskPayload<T extends TaskName> = z.infer<(typeof TASKS)[T]['schema']>
export const TASK_NAMES = Object.keys(TASKS) as TaskName[]

/** True when test-aid tasks are switched on (tests only; the production environment never sets this). */
export const testTasksEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.WORKER_ENABLE_TEST_TASKS === '1'

/** The task names usable in this environment: every catalogue task except the test aids unless they are enabled. */
export const enabledTaskNames = (env: Record<string, string | undefined> = process.env): TaskName[] =>
  TASK_NAMES.filter((name) => !(TASKS[name] as TaskDefinition).testOnly || testTasksEnabled(env))

/** A job that must NOT be retried: the handler (or the worker) throws it; the ledger is marked failed and the job is completed. */
export class NonRetryableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NonRetryableError'
  }
}

export const isTaskName = (name: string): name is TaskName => Object.hasOwn(TASKS, name)

/** Validates a payload for a task: the generic shape rules first, then the task's own strict schema. Returns the parsed value. */
export function parsePayload<T extends TaskName>(task: T, payload: unknown): TaskPayload<T> {
  if (!isTaskName(task)) throw new JobError('unknown_task', `unknown task "${String(task).slice(0, 60)}"`)
  assertSafePayload(payload)
  const parsed = TASKS[task].schema.safeParse(payload)
  if (!parsed.success) {
    // Paths and codes only: an issue message can quote the offending value.
    const where = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.code}`).join(', ')
    throw new JobError('invalid_payload', `payload for ${task} refused: ${where}`)
  }
  return parsed.data as TaskPayload<T>
}
