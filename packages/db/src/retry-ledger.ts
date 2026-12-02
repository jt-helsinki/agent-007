// The retry ledger (task S06): durable, queryable retry history per job and per operation intent. `job_records` keeps only the LAST attempt of a job;
// `job_retry_events` keeps one row per failed or deferred attempt (attempt number, fixed reason code, next run time, outcome). Nothing here stores a payload, a title,
// a provider message or an error text: the reason is a code from `@marketplace/domain` (`retryReasonCode`). Written by the worker wrapper (a failed attempt) and by the
// handlers that defer on a provider wait (`recordRetryEvent`); read by `listRetries` and `retrySummaryByAccount` (OPS01 and the accounts screen later); pruned by `pruneRetryEvents`.
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm'
import { RETRY_EVENT_RETENTION_DAYS, type RetryOutcome } from '@marketplace/domain'
import type { Db, DbOrTx } from './client.ts'
import { jobRetryEvents, jobRecords } from './schema/operations.ts'

export type RetryEventInput = {
  workspaceId: string
  jobType: string
  queueJobId?: string | null
  queueName?: string | null
  accountId?: string | null
  operationIntentId?: string | null
  attempt: number
  maxAttempts: number
  /** A fixed code (`retryReasonCode`, or a code of the vocabulary). */
  reasonCode: string
  outcome: RetryOutcome
  nextRunAt?: Date | null
}

/** Appends one retry event. Returns false (and writes nothing) when the reason code is not a fixed-format code: free text can never get in. */
export async function recordRetryEvent(db: DbOrTx, input: RetryEventInput): Promise<boolean> {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(input.reasonCode)) return false
  await db.insert(jobRetryEvents).values({
    workspaceId: input.workspaceId, jobType: input.jobType, queueJobId: input.queueJobId ?? null, queueName: input.queueName ?? null, accountId: input.accountId ?? null,
    operationIntentId: input.operationIntentId ?? null, attempt: Math.max(1, Math.trunc(input.attempt)), maxAttempts: Math.max(1, Math.trunc(input.maxAttempts)),
    reasonCode: input.reasonCode, outcome: input.outcome, nextRunAt: input.nextRunAt ?? null,
  })
  return true
}

/**
 * Appends a retry event for a job the ledger already knows (`job_records.queue_job_id`): the job type, queue, operation intent and account are copied from the
 * ledger row (the account comes from an `acct:`, `orders:` or `recon:` queue name or a marketplace_account entity, and only when it exists in the workspace). Returns false
 * when there is no such ledger row or the reason is not a fixed-format code. A `retry_scheduled` event without `nextRunAt` records Graphile's own backoff time, `now + exp(least(attempt, 10))` seconds
 * (the formula `markJobAttemptFailed` also uses), so it can be written BEFORE the ledger row changes state.
 */
export async function recordJobRetry(
  db: DbOrTx,
  queueJobId: string,
  input: { attempt: number; maxAttempts: number; reasonCode: string; outcome: RetryOutcome; nextRunAt?: Date | null },
): Promise<boolean> {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(input.reasonCode)) return false
  const { rows } = await db.execute(sql`
    insert into job_retry_events (workspace_id, job_type, queue_job_id, queue_name, account_id, operation_intent_id, attempt, max_attempts, reason_code, outcome, next_run_at)
    select j.workspace_id, j.job_type, j.queue_job_id, j.queue_name, a.id, j.operation_intent_id, ${Math.max(1, Math.trunc(input.attempt))}::int, ${Math.max(1, Math.trunc(input.maxAttempts))}::int,
           ${input.reasonCode}::text, ${input.outcome}::text,
           coalesce(${input.nextRunAt ? input.nextRunAt.toISOString() : null}::timestamptz, case when ${input.outcome}::text = 'retry_scheduled' then now() + (exp(least(${Math.max(1, Math.trunc(input.attempt))}::int, 10)) * interval '1 second') end)
    from job_records j
    left join marketplace_accounts a on a.workspace_id = j.workspace_id and a.id::text = coalesce(
      case when j.entity_type = 'marketplace_account' then j.entity_id::text end,
      split_part(j.queue_name, ':', 2))
    where j.queue_job_id = ${queueJobId}
    returning 1`)
  return rows.length > 0
}

export type RetryQuery = { workspaceId: string; queueJobId?: string; operationIntentId?: string; accountId?: string; since?: Date; limit?: number }
export type RetryRow = {
  id: string
  jobType: string
  queueJobId: string | null
  queueName: string | null
  accountId: string | null
  operationIntentId: string | null
  attempt: number
  maxAttempts: number
  reasonCode: string
  outcome: string
  nextRunAt: Date | null
  occurredAt: Date
  /** The job's current ledger status (`job_records`), when the job is still known. */
  jobStatus: string | null
}

/** Newest first, workspace scoped, at most 200 rows (default 50). */
export async function listRetries(db: DbOrTx, q: RetryQuery): Promise<RetryRow[]> {
  const where = and(
    eq(jobRetryEvents.workspaceId, q.workspaceId),
    q.queueJobId ? eq(jobRetryEvents.queueJobId, q.queueJobId) : undefined,
    q.operationIntentId ? eq(jobRetryEvents.operationIntentId, q.operationIntentId) : undefined,
    q.accountId ? eq(jobRetryEvents.accountId, q.accountId) : undefined,
    q.since ? gte(jobRetryEvents.createdAt, q.since) : undefined,
  )
  const rows = await db
    .select({ e: jobRetryEvents, jobStatus: jobRecords.status })
    .from(jobRetryEvents)
    .leftJoin(jobRecords, and(eq(jobRecords.workspaceId, jobRetryEvents.workspaceId), eq(jobRecords.queueJobId, jobRetryEvents.queueJobId)))
    .where(where)
    .orderBy(desc(jobRetryEvents.createdAt), desc(jobRetryEvents.id))
    .limit(Math.min(200, Math.max(1, q.limit ?? 50)))
  return rows.map(({ e, jobStatus }) => ({
    id: e.id, jobType: e.jobType, queueJobId: e.queueJobId, queueName: e.queueName, accountId: e.accountId, operationIntentId: e.operationIntentId, attempt: e.attempt,
    maxAttempts: e.maxAttempts, reasonCode: e.reasonCode, outcome: e.outcome, nextRunAt: e.nextRunAt, occurredAt: e.createdAt, jobStatus,
  }))
}

export type RetrySummary = { accountId: string; events: number; deferred: number; exhausted: number; lastAt: Date; topReason: string }

/** Per account, since `since`: how many retry events, how many deferrals and exhausted jobs, the latest one and the most frequent reason. */
export async function retrySummaryByAccount(db: DbOrTx, workspaceId: string, since: Date): Promise<RetrySummary[]> {
  const { rows } = await db.execute<{ account_id: string; events: number; deferred: number; exhausted: number; last_at: Date | string; top_reason: string }>(sql`
    select account_id,
           count(*)::int as events,
           count(*) filter (where outcome = 'deferred')::int as deferred,
           count(*) filter (where outcome in ('exhausted', 'non_retryable'))::int as exhausted,
           max(created_at) as last_at,
           mode() within group (order by reason_code) as top_reason
    from job_retry_events
    where workspace_id = ${workspaceId} and account_id is not null and created_at >= ${since.toISOString()}
    group by account_id
    order by max(created_at) desc`)
  return rows.map((r) => ({ accountId: r.account_id, events: r.events, deferred: r.deferred, exhausted: r.exhausted, lastAt: new Date(r.last_at), topReason: r.top_reason }))
}

/** Retention: deletes events older than `olderThanDays` (default `RETRY_EVENT_RETENTION_DAYS`, 30). Returns the number deleted. Called by the account upkeep job. */
export async function pruneRetryEvents(db: Db, options: { olderThanDays?: number; now?: Date } = {}): Promise<number> {
  const days = Math.max(1, Math.trunc(options.olderThanDays ?? RETRY_EVENT_RETENTION_DAYS))
  const cutoff = new Date((options.now ?? new Date()).getTime() - days * 86_400_000)
  const deleted = await db.delete(jobRetryEvents).where(lt(jobRetryEvents.createdAt, cutoff)).returning({ id: jobRetryEvents.id })
  return deleted.length
}
