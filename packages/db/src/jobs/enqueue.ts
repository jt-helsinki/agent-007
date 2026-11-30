import { sql } from 'drizzle-orm'
import { jobRecords } from '../schema/operations.ts'
import type { Tx } from '../client.ts'
import { assertSafePayload, JobError, isTaskName, parsePayload, TASKS, testTasksEnabled, type TaskDefinition, type TaskName, type TaskPayload } from './catalogue.ts'
import { GRAPHILE_SCHEMA } from './constants.ts'
import { JOB_PRIORITY, JOB_PRIORITY_NAMES, type JobPriorityName } from './priority.ts'

export type EnqueueJobInput<T extends TaskName> = {
  workspaceId: string
  task: T
  payload: TaskPayload<T>
  /** Default: the task's own default (see the catalogue). */
  priority?: JobPriorityName
  /** Not before this instant (database time is used when omitted). */
  runAt?: Date
  /**
   * Deduplication key (stored as `<task>:<jobKey>`). Graphile's `replace` mode: while a PENDING job with this key exists, a new
   * enqueue UPDATES it (payload, priority, run_at, max_attempts; attempts reset to 0) instead of adding a second job, so there is
   * at most one pending job per key. If the existing job is RUNNING, Graphile clears its key and schedules a NEW job: both run.
   * A completed job leaves no trace of its key. A PERMANENTLY FAILED job keeps its key: `replace` revives it (attempts reset), and
   * `unsafe_dedupe` returns it untouched. Convention: jobKey = the operation key (a domain idempotency key; the task name is
   * prefixed here), up to 255 characters of A-Z a-z 0-9 . _ : / % ~ -. Handlers must be idempotent whatever the key.
   */
  jobKey?: string
  /**
   * What an existing job with the same key means (Graphile `job_key_mode`). `replace` (default): update it. `preserve_run_at`: update it
   * but keep its `run_at` (throttling) - Graphile still takes the new `run_at` when the job already failed (attempts > 0).
   * `unsafe_dedupe`: if ANY job with the key exists (running or permanently failed too) change nothing and return it; the new
   * request is dropped, so only use it when a repeat truly adds nothing.
   */
  keyMode?: 'replace' | 'preserve_run_at' | 'unsafe_dedupe'
  /** The operation intent this job carries out, if any (`job_records.operation_intent_id`). */
  operationIntentId?: string
  /** Total tries including the first. Default: the task's own default; 1 to 25. */
  maxAttempts?: number
  /** A named queue runs its jobs ONE AT A TIME, in priority order (Graphile). Use a low-cardinality name; default: none (parallel). */
  queueName?: string
  /** The business entity the job concerns (shown in the ledger). */
  entity?: { type: string; id: string }
  /** Ties the job to the request or sale that caused it (logs and the ledger). */
  correlationId?: string
}

export type EnqueuedJob = {
  /** `job_records.id`. */
  ledgerId: string
  /** Graphile's job id (`graphile_worker.jobs.id`, a bigint kept as a string). */
  queueJobId: string
  /** True when a pending job with the same `jobKey` was updated instead of a new job being added. */
  replaced: boolean
}

const SHORT_TEXT = /^[A-Za-z0-9._:/-]{1,100}$/
const JOB_KEY = /^[A-Za-z0-9._:/%~-]{1,255}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_ATTEMPTS_LIMIT = 25

/** Drizzle's `Db` has no `rollback`; a transaction (`db.transaction(async (tx) => ...)`, also a nested one) does. */
function assertInTransaction(tx: unknown): void {
  if (typeof tx !== 'object' || tx === null || typeof (tx as { rollback?: unknown }).rollback !== 'function') {
    throw new JobError('not_in_transaction', 'enqueueJob must be called with a transaction handle (db.transaction(async (tx) => ...)), not a plain connection')
  }
}

/**
 * The ONLY way to put a job on the queue. Inside the CALLER'S transaction it (1) calls Graphile's SQL `add_job` and (2) inserts the
 * `job_records` ledger row, both on the same connection, so a rollback removes both and a commit makes both visible at once: a
 * job exists if and only if its ledger row does. (The `outbox` table is not used for this handoff.)
 *
 * Validation happens first and writes nothing: unknown task, a payload that is not a flat object of ids and small scalars, or
 * that violates the task's strict schema, a bad priority or attempt count, all throw `JobError`. The payload is never logged.
 * The job runs at least once (see the catalogue); a failure retries with Graphile's exponential backoff `exp(least(attempts, 10))`
 * seconds (about 2.7 s, 7.4 s, 20 s, 55 s, 2.5 min, ... capped near 6 h) until `maxAttempts`, then the ledger row is `failed`.
 */
export async function enqueueJob<T extends TaskName>(tx: Tx, input: EnqueueJobInput<T>): Promise<EnqueuedJob> {
  assertInTransaction(tx)
  if (!isTaskName(input.task)) throw new JobError('unknown_task', `unknown task "${String(input.task).slice(0, 60)}"`)
  const definition = TASKS[input.task] as TaskDefinition
  if (definition.testOnly && !testTasksEnabled()) throw new JobError('test_task_disabled', `task ${input.task} is a test aid and is disabled here`)
  const payload = parsePayload(input.task, input.payload)
  // Stryker disable next-line CallExpression: parsePayload above already runs assertSafePayload on the same value; this is a second, identical check
  assertSafePayload(payload)

  const priorityName = input.priority ?? definition.priority
  if (!JOB_PRIORITY_NAMES.includes(priorityName)) throw new JobError('invalid_options', 'priority must be one of critical, normal, low')
  const priority = JOB_PRIORITY[priorityName]
  const maxAttempts = input.maxAttempts ?? definition.maxAttempts
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) {
    throw new JobError('invalid_options', `maxAttempts must be an integer from 1 to ${MAX_ATTEMPTS_LIMIT}`)
  }
  if (input.runAt !== undefined && !(input.runAt instanceof Date && Number.isFinite(input.runAt.getTime()))) throw new JobError('invalid_options', 'runAt must be a valid Date')
  for (const [name, value] of [['queueName', input.queueName], ['correlationId', input.correlationId], ['entity.type', input.entity?.type]] as const) {
    // Stryker disable next-line ConditionalExpression: the string 'undefined' also matches SHORT_TEXT, so testing an absent option against the pattern gives the same answer
    if (value !== undefined && !SHORT_TEXT.test(value)) throw new JobError('invalid_options', `${name} must be 1 to 100 characters of A-Z a-z 0-9 . _ : / -`)
  }
  // Stryker disable next-line ConditionalExpression: the string 'undefined' also matches JOB_KEY, so testing an absent key against the pattern gives the same answer
  if (input.jobKey !== undefined && !JOB_KEY.test(input.jobKey)) throw new JobError('invalid_options', 'jobKey must be 1 to 255 characters of A-Z a-z 0-9 . _ : / % ~ -')
  if (input.entity !== undefined && !UUID.test(input.entity.id)) throw new JobError('invalid_options', 'entity.id must be a uuid')
  if (input.operationIntentId !== undefined && !UUID.test(input.operationIntentId)) throw new JobError('invalid_options', 'operationIntentId must be a uuid')
  const keyMode = input.keyMode ?? 'replace'
  if (!['replace', 'preserve_run_at', 'unsafe_dedupe'].includes(keyMode)) throw new JobError('invalid_options', 'keyMode must be replace, preserve_run_at or unsafe_dedupe')
  const jobKey = input.jobKey === undefined ? null : `${input.task}:${input.jobKey}`
  const runAt = input.runAt ? input.runAt.toISOString() : null

  // (1) The queue side. add_job is a plain function call on THIS transaction's connection.
  // (drizzle's raw `execute` returns timestamps as strings)
  const added = await tx.execute<{ id: string; revision: number; run_at: string }>(sql`
    select id::text as id, revision, run_at
    from ${sql.identifier(GRAPHILE_SCHEMA)}.add_job(
      ${input.task}::text,
      ${JSON.stringify(payload)}::json,
      queue_name => ${input.queueName ?? null}::text,
      run_at => ${runAt}::timestamptz,
      max_attempts => ${maxAttempts}::int,
      job_key => ${jobKey}::text,
      job_key_mode => ${keyMode}::text,
      priority => ${priority}::int
    )`)
  const job = added.rows[0]
  // Stryker disable next-line ConditionalExpression,StringLiteral: unreachable: add_job always returns the job it created, replaced or (unsafe_dedupe) found
  if (!job) throw new JobError('invalid_options', 'the queue returned no job') // unreachable with job_key_mode = replace
  const queueJobId = job.id
  const replaced = job.revision > 0

  // (2) The ledger side, same transaction. A replaced job already has its row (same Graphile id): reset it, do not add another.
  const values = {
    workspaceId: input.workspaceId,
    jobType: input.task,
    queueJobId,
    queueName: input.queueName ?? null,
    entityType: input.entity?.type ?? null,
    entityId: input.entity?.id ?? null,
    operationIntentId: input.operationIntentId ?? null,
    status: 'queued',
    priority,
    attempts: 0,
    maxAttempts,
    runAt: new Date(job.run_at),
    startedAt: null,
    finishedAt: null,
    lastError: null,
    correlationId: input.correlationId ?? null,
  }
  const insert = tx.insert(jobRecords).values(values)
  if (keyMode === 'unsafe_dedupe') {
    // An existing job (even a running or failed one) is returned untouched: do not rewrite its ledger row either.
    const [created] = await insert.onConflictDoNothing().returning({ id: jobRecords.id })
    if (created) return { ledgerId: created.id, queueJobId, replaced: false }
    const [existing] = await tx.select({ id: jobRecords.id }).from(jobRecords).where(sql`${jobRecords.workspaceId} = ${input.workspaceId} and ${jobRecords.queueJobId} = ${queueJobId}`)
    // Stryker disable next-line ConditionalExpression,StringLiteral: unreachable: an unsafe_dedupe conflict means the ledger row exists
    if (!existing) throw new JobError('invalid_options', 'the ledger returned no row')
    return { ledgerId: existing.id, queueJobId, replaced: true }
  }
  const [row] = await insert
    .onConflictDoUpdate({
      target: [jobRecords.workspaceId, jobRecords.queueJobId],
      targetWhere: sql`${jobRecords.queueJobId} is not null`,
      set: { ...values, version: sql`${jobRecords.version} + 1` },
    })
    .returning({ id: jobRecords.id })
  // Stryker disable next-line ConditionalExpression,StringLiteral: unreachable: an upsert with returning always yields a row
  if (!row) throw new JobError('invalid_options', 'the ledger returned no row')
  return { ledgerId: row.id, queueJobId, replaced }
}
