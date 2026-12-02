// The automation centre (task OPS01): job history, failures, safe retry, sync lag, alerts and correlation. READS are workspace scoped and carry fixed codes,
// ids, counts and times ONLY (never a payload, a title, a buyer reference, a chat id, a token or a provider message: error text is reduced to a code by the
// pure rules in `@marketplace/domain` automation.ts). WRITES are explicit, owner triggered, idempotent and audited in the same transaction:
//  - `retryJob` moves a FAILED job back to the queue with its own payload (Graphile `reschedule_jobs`); nothing is enqueued, so nothing can be duplicated,
//    and a job that carries an operation intent is retried only while the intent is open (the handler then applies the intent rules);
//  - `resendAlert` / `retryFailedFile` use the existing `resendNotification` / `retryTelegramFile`;
//  - `repairJobLedger`, `repairMedia`, `repairNotifications` call the existing repair functions and audit their counts.
// No function here calls a provider, Telegram or the filesystem.
import { and, eq, sql } from 'drizzle-orm'
import {
  CORRELATION_ID_PATTERN, fixedCode, jobErrorCode, jobRetryDecision, parseRateLimitState, type JobRetryRefusal, type JobView, type RateLimitCode,
} from '@marketplace/domain'
import { recordAudit } from './audit.ts'
import type { Db, DbOrTx, Tx } from './client.ts'
import { isTaskName, TASKS } from './jobs/catalogue.ts'
import { GRAPHILE_SCHEMA } from './jobs/constants.ts'
import { reconcileJobLedger, type ReconcileResult } from './jobs/reconcile.ts'
import { reconcilePendingNotifications, resendNotification, NotificationStoreError } from './notifications.ts'
import { RATE_LIMIT_KEY_PREFIX } from './rate-limit.ts'
import { jobRecords } from './schema/operations.ts'
import { reconcileStrandedMedia, retryTelegramFile, RETRYABLE_REASON } from './telegram-media.ts'

export const AUTOMATION_PAGE_MAX = 50
const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString())
const asDate = (v: Date | string | null): Date | null => (v === null ? null : new Date(v))
const codeOrNull = (v: string | null): string | null => (v !== null && /^[a-z][a-z0-9_]{0,63}$/.test(v) ? v : null)
const pageOf = (page: number | undefined, size: number | undefined) => {
  const pageSize = Math.min(AUTOMATION_PAGE_MAX, Math.max(1, Math.trunc(size ?? 25)))
  const p = Math.max(1, Math.trunc(page ?? 1))
  return { page: p, pageSize, offset: (p - 1) * pageSize }
}

/** The account a job belongs to: its entity (an account) or the `acct:`/`orders:`/`recon:` queue name, only when the account exists in the workspace. */
const ACCOUNT_JOIN = sql`left join marketplace_accounts a on a.workspace_id = j.workspace_id and a.id::text = coalesce(
  case when j.entity_type = 'marketplace_account' then j.entity_id::text end,
  case when j.queue_name ~ '^(acct|orders|recon):[0-9a-f-]{36}$' then split_part(j.queue_name, ':', 2) end)`

// ---------------------------------------------------------------------------------------------------------------------------------
// Job history

export type JobHistoryQuery = { workspaceId: string; view?: JobView; status?: string; jobType?: string; accountId?: string; correlationId?: string; page?: number; pageSize?: number }
export type JobHistoryRow = {
  id: string
  jobType: string
  status: string
  attempts: number
  maxAttempts: number
  priority: number
  queueName: string | null
  runAt: Date
  startedAt: Date | null
  finishedAt: Date | null
  createdAt: Date
  correlationId: string | null
  entityType: string | null
  hasIntent: boolean
  account: { id: string; name: string } | null
  /** A fixed code (`jobErrorCode`), never the error text. */
  errorCode: string | null
  /** Seconds a due job has waited past its run time (null when it is not waiting, or not yet due). */
  waitingSeconds: number | null
}

type RawJob = {
  id: string; job_type: string; status: string; attempts: number; max_attempts: number; priority: number; queue_name: string | null; run_at: Date | string; started_at: Date | string | null
  finished_at: Date | string | null; created_at: Date | string; correlation_id: string | null; entity_type: string | null; operation_intent_id: string | null; last_error: string | null
  account_id: string | null; account_name: string | null; retry_reason: string | null; waiting: number | null; total?: number
}

const JOB_COLUMNS = sql`j.id, j.job_type, j.status, j.attempts, j.max_attempts, j.priority, j.queue_name, j.run_at, j.started_at, j.finished_at, j.created_at, j.correlation_id,
  j.entity_type, j.operation_intent_id, j.last_error, a.id as account_id, a.display_name as account_name,
  (select r.reason_code from job_retry_events r where r.workspace_id = j.workspace_id and r.queue_job_id = j.queue_job_id order by r.created_at desc, r.id desc limit 1) as retry_reason,
  case when j.status = 'queued' and j.run_at <= clock_timestamp() then extract(epoch from (clock_timestamp() - j.run_at))::float8 end as waiting`

const jobRowOf = (r: RawJob): JobHistoryRow => ({
  id: r.id, jobType: r.job_type, status: r.status, attempts: r.attempts, maxAttempts: r.max_attempts, priority: r.priority, queueName: r.queue_name, runAt: new Date(r.run_at),
  startedAt: asDate(r.started_at), finishedAt: asDate(r.finished_at), createdAt: new Date(r.created_at), correlationId: r.correlation_id, entityType: r.entity_type, hasIntent: r.operation_intent_id !== null,
  account: r.account_id !== null ? { id: r.account_id, name: r.account_name ?? '' } : null,
  errorCode: r.status === 'failed' || (r.status === 'queued' && r.attempts > 0) ? jobErrorCode(r.last_error, r.retry_reason) : null,
  waitingSeconds: r.waiting === null ? null : Math.max(0, Math.round(r.waiting)),
})

export async function listJobHistory(db: DbOrTx, q: JobHistoryQuery): Promise<{ items: JobHistoryRow[]; total: number; page: number; pageSize: number }> {
  const { page, pageSize, offset } = pageOf(q.page, q.pageSize)
  const view = q.view ?? 'all'
  const where = [sql`j.workspace_id = ${q.workspaceId}`]
  if (view === 'attention') where.push(sql`(j.status = 'failed' or (j.status = 'queued' and j.attempts > 0))`)
  else if (view === 'active') where.push(sql`j.status in ('queued', 'running')`)
  else if (view === 'finished') where.push(sql`j.status in ('succeeded', 'failed', 'cancelled')`)
  if (q.status !== undefined) where.push(sql`j.status = ${q.status}`)
  if (q.jobType !== undefined) where.push(sql`j.job_type = ${q.jobType}`)
  if (q.accountId !== undefined) where.push(sql`a.id = ${q.accountId}::uuid`)
  if (q.correlationId !== undefined) where.push(sql`j.correlation_id = ${q.correlationId}`)
  const { rows } = await db.execute<RawJob>(sql`
    select ${JOB_COLUMNS}, count(*) over()::int as total
    from job_records j ${ACCOUNT_JOIN}
    where ${sql.join(where, sql` and `)}
    order by j.updated_at desc, j.id desc
    limit ${pageSize} offset ${offset}`)
  let total = rows[0]?.total ?? 0
  if (rows.length === 0 && offset > 0) {
    const { rows: c } = await db.execute<{ n: number }>(sql`select count(*)::int as n from job_records j ${ACCOUNT_JOIN} where ${sql.join(where, sql` and `)}`)
    total = c[0]!.n
  }
  return { items: rows.map(jobRowOf), total, page, pageSize }
}

export type JobDetailRow = {
  job: JobHistoryRow
  /** Whether the owner may retry it now, and if not why (a refusal code). */
  retry: { allowed: true } | { allowed: false; code: JobRetryRefusal }
  retries: { id: string; attempt: number; maxAttempts: number; reasonCode: string; outcome: string; nextRunAt: Date | null; occurredAt: Date }[]
  intent: { id: string; operationType: string; status: string; attempts: number; errorCode: string | null; completedAt: Date | null } | null
}

type RetryFacts = { status: string; jobType: string; queueJobId: string | null; intentStatus: string | null; hasQueueJob: boolean; locked: boolean }

async function loadRetryFacts(db: DbOrTx, workspaceId: string, ledgerId: string): Promise<(RetryFacts & { id: string; attempts: number; correlationId: string | null }) | null> {
  const { rows } = await db.execute<{ id: string; status: string; job_type: string; queue_job_id: string | null; attempts: number; correlation_id: string | null; intent_status: string | null; gid: string | null; locked: boolean | null }>(sql`
    select j.id, j.status, j.job_type, j.queue_job_id, j.attempts, j.correlation_id, i.status as intent_status, g.id::text as gid, (g.locked_at is not null) as locked
    from job_records j
    left join operation_intents i on i.id = j.operation_intent_id and i.workspace_id = j.workspace_id
    left join ${sql.identifier(GRAPHILE_SCHEMA)}.jobs g on j.queue_job_id is not null and g.id::text = j.queue_job_id
    where j.id = ${ledgerId}::uuid and j.workspace_id = ${workspaceId}`)
  const r = rows[0]
  if (!r) return null
  return { id: r.id, status: r.status, jobType: r.job_type, queueJobId: r.queue_job_id, attempts: r.attempts, correlationId: r.correlation_id, intentStatus: r.intent_status, hasQueueJob: r.gid !== null, locked: r.locked === true }
}

const retryAllowed = (f: RetryFacts): JobDetailRow['retry'] => {
  const d = jobRetryDecision({ status: f.status, knownTask: isTaskName(f.jobType) && !(TASKS[f.jobType] as { testOnly?: boolean }).testOnly, hasQueueJob: f.hasQueueJob, locked: f.locked, intentStatus: f.intentStatus })
  return d.ok ? { allowed: true } : { allowed: false, code: d.code }
}

export async function getJobDetail(db: DbOrTx, workspaceId: string, ledgerId: string): Promise<JobDetailRow | null> {
  const { rows } = await db.execute<RawJob>(sql`select ${JOB_COLUMNS} from job_records j ${ACCOUNT_JOIN} where j.id = ${ledgerId}::uuid and j.workspace_id = ${workspaceId}`)
  const raw = rows[0]
  if (!raw) return null
  const facts = (await loadRetryFacts(db, workspaceId, ledgerId))!
  const { rows: ev } = await db.execute<{ id: string; attempt: number; max_attempts: number; reason_code: string; outcome: string; next_run_at: Date | string | null; created_at: Date | string }>(sql`
    select e.id, e.attempt, e.max_attempts, e.reason_code, e.outcome, e.next_run_at, e.created_at from job_retry_events e
    where e.workspace_id = ${workspaceId} and e.queue_job_id = ${facts.queueJobId} order by e.created_at desc, e.id desc limit 25`)
  const { rows: intent } = await db.execute<{ id: string; operation_type: string; status: string; attempts: number; last_error: string | null; completed_at: Date | string | null }>(sql`
    select i.id, i.operation_type, i.status, i.attempts, i.last_error, i.completed_at from operation_intents i
    join job_records j on j.operation_intent_id = i.id and j.workspace_id = i.workspace_id where j.id = ${ledgerId}::uuid and i.workspace_id = ${workspaceId}`)
  return {
    job: jobRowOf(raw),
    retry: retryAllowed(facts),
    retries: ev.map((e) => ({ id: e.id, attempt: e.attempt, maxAttempts: e.max_attempts, reasonCode: e.reason_code, outcome: e.outcome, nextRunAt: asDate(e.next_run_at), occurredAt: new Date(e.created_at) })),
    intent: intent[0] ? { id: intent[0].id, operationType: intent[0].operation_type, status: intent[0].status, attempts: intent[0].attempts, errorCode: codeOrNull(fixedCode(intent[0].last_error)), completedAt: asDate(intent[0].completed_at) } : null,
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Correlation: everything one request or sale touched, linked by its correlation id

export type CorrelationView = {
  correlationId: string
  jobs: JobHistoryRow[]
  intents: { id: string; operationType: string; status: string; attempts: number; errorCode: string | null }[]
  /** Audit events: action name, actor kind and time only (the change body is never returned here). */
  audit: { id: string; action: string; actorType: string; targetType: string; occurredAt: Date }[]
  notifications: { id: string; kind: string; severity: string; deliveryState: string; createdAt: Date }[]
}

export async function getCorrelation(db: DbOrTx, workspaceId: string, correlationId: string): Promise<CorrelationView | null> {
  if (!CORRELATION_ID_PATTERN.test(correlationId)) return null
  const { rows: jobs } = await db.execute<RawJob>(sql`
    select ${JOB_COLUMNS} from job_records j ${ACCOUNT_JOIN} where j.workspace_id = ${workspaceId} and j.correlation_id = ${correlationId} order by j.created_at, j.id limit 50`)
  const { rows: audit } = await db.execute<{ id: string; action: string; actor_type: string; target_type: string; occurred_at: Date | string }>(sql`
    select id, action, actor_type, target_type, occurred_at from audit_logs where workspace_id = ${workspaceId} and correlation_id = ${correlationId} order by occurred_at, id limit 50`)
  if (jobs.length === 0 && audit.length === 0) return null
  const { rows: intents } = await db.execute<{ id: string; operation_type: string; status: string; attempts: number; last_error: string | null }>(sql`
    select distinct i.id, i.operation_type, i.status, i.attempts, i.last_error from operation_intents i
    join job_records j on j.operation_intent_id = i.id and j.workspace_id = i.workspace_id where j.workspace_id = ${workspaceId} and j.correlation_id = ${correlationId}`)
  const { rows: notes } = await db.execute<{ id: string; kind: string; severity: string; delivery_state: string; created_at: Date | string }>(sql`
    select distinct n.id, n.kind, n.severity, n.delivery_state, n.created_at from notifications n
    join job_records j on j.entity_type = 'notification' and j.entity_id = n.id and j.workspace_id = n.workspace_id
    where n.workspace_id = ${workspaceId} and j.correlation_id = ${correlationId} order by n.created_at, n.id`)
  return {
    correlationId,
    jobs: jobs.map(jobRowOf),
    intents: intents.map((i) => ({ id: i.id, operationType: i.operation_type, status: i.status, attempts: i.attempts, errorCode: codeOrNull(fixedCode(i.last_error)) })),
    audit: audit.map((a) => ({ id: a.id, action: a.action, actorType: a.actor_type, targetType: a.target_type, occurredAt: new Date(a.occurred_at) })),
    notifications: notes.map((n) => ({ id: n.id, kind: n.kind, severity: n.severity, deliveryState: n.delivery_state, createdAt: new Date(n.created_at) })),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Status dashboard

export type AutomationOverview = {
  now: Date
  jobs: {
    queued: number
    running: number
    retrying: number
    failed: number
    succeededLastDay: number
    failedLastDay: number
    /** Jobs that are due but not running (the queue's lag): how many, and how long the oldest has waited. */
    dueWaiting: number
    oldestDueSeconds: number | null
    /** `running` rows started more than an hour ago (likely stuck). */
    longRunning: number
  }
  rateLimits: { accountId: string; accountName: string; code: RateLimitCode; until: Date; consecutive: number }[]
  intents: { uncertain: number; open: number; failedLastWeek: number }
  notifications: { pending: number; failed: number; suppressed: number; sentLastDay: number }
  media: { filesPending: number; filesFailed: number; imagesPending: number; imagesFailed: number }
  reconciliation: { accountId: string; accountName: string; lastCode: string | null; lastFinishedAt: Date | null; lastSuccessAt: Date | null }[]
  retries: { accountId: string | null; jobType: string; reasonCode: string; outcome: string; occurredAt: Date }[]
  retrySummary: { events: number; deferred: number; exhausted: number }
}

export const FAILED_WINDOW_DAYS = 7
export const LONG_RUNNING_MS = 3_600_000

export async function readAutomationOverview(db: DbOrTx, workspaceId: string): Promise<AutomationOverview> {
  const { rows: clock } = await db.execute<{ now: Date | string }>(sql`select clock_timestamp() as now`)
  const now = new Date(clock[0]!.now)
  const { rows: j } = await db.execute<{ queued: number; running: number; retrying: number; failed: number; ok_day: number; failed_day: number; due: number; oldest: number | null; long_running: number }>(sql`
    select count(*) filter (where status = 'queued')::int as queued,
           count(*) filter (where status = 'running')::int as running,
           count(*) filter (where status = 'queued' and attempts > 0)::int as retrying,
           count(*) filter (where status = 'failed' and finished_at >= now() - make_interval(days => ${FAILED_WINDOW_DAYS}))::int as failed,
           count(*) filter (where status = 'succeeded' and finished_at >= now() - interval '1 day')::int as ok_day,
           count(*) filter (where status = 'failed' and finished_at >= now() - interval '1 day')::int as failed_day,
           count(*) filter (where status = 'queued' and run_at <= clock_timestamp())::int as due,
           (max(extract(epoch from (clock_timestamp() - run_at))) filter (where status = 'queued' and run_at <= clock_timestamp()))::float8 as oldest,
           count(*) filter (where status = 'running' and started_at < now() - (${LONG_RUNNING_MS}::bigint * interval '1 millisecond'))::int as long_running
    from job_records where workspace_id = ${workspaceId}`)
  const jr = j[0]!

  const { rows: limits } = await db.execute<{ key: string; value: unknown; name: string | null }>(sql`
    select s.key, s.value, a.display_name as name from settings s
    left join marketplace_accounts a on a.workspace_id = s.workspace_id and a.id::text = substr(s.key, ${RATE_LIMIT_KEY_PREFIX.length + 1})
    where s.workspace_id = ${workspaceId} and s.key like ${`${RATE_LIMIT_KEY_PREFIX}%`}`)
  const rateLimits: AutomationOverview['rateLimits'] = []
  for (const l of limits) {
    const state = parseRateLimitState(l.value)
    if (!state || l.name === null || new Date(state.until).getTime() <= now.getTime()) continue // a limit that ended, or of an account that is gone, is not shown
    rateLimits.push({ accountId: l.key.slice(RATE_LIMIT_KEY_PREFIX.length), accountName: l.name, code: state.code, until: new Date(state.until), consecutive: state.consecutive })
  }
  rateLimits.sort((x, y) => x.until.getTime() - y.until.getTime() || x.accountId.localeCompare(y.accountId))

  const { rows: i } = await db.execute<{ uncertain: number; open: number; failed: number }>(sql`
    select count(*) filter (where status = 'uncertain')::int as uncertain,
           count(*) filter (where status in ('pending', 'in_progress'))::int as open,
           count(*) filter (where status = 'failed' and updated_at >= now() - make_interval(days => ${FAILED_WINDOW_DAYS}))::int as failed
    from operation_intents where workspace_id = ${workspaceId}`)
  const { rows: n } = await db.execute<{ pending: number; failed: number; suppressed: number; sent: number }>(sql`
    select count(*) filter (where delivery_state = 'pending')::int as pending, count(*) filter (where delivery_state = 'failed')::int as failed,
           count(*) filter (where delivery_state = 'suppressed')::int as suppressed,
           count(*) filter (where delivery_state = 'sent' and delivered_at >= now() - interval '1 day')::int as sent
    from notifications where workspace_id = ${workspaceId}`)
  const { rows: m } = await db.execute<{ fp: number; ff: number; ip: number; if_: number }>(sql`
    select (select count(*) from telegram_files where workspace_id = ${workspaceId} and download_state = 'pending')::int as fp,
           (select count(*) from telegram_files where workspace_id = ${workspaceId} and download_state = 'failed')::int as ff,
           (select count(*) from product_images where workspace_id = ${workspaceId} and upload_state = 'pending')::int as ip,
           (select count(*) from product_images where workspace_id = ${workspaceId} and upload_state = 'failed')::int as if_`)
  const { rows: rec } = await db.execute<{ account_id: string; name: string; last_code: string | null; last_finished_at: Date | string | null; last_success_at: Date | string | null }>(sql`
    select r.account_id, a.display_name as name, r.last_code, r.last_finished_at, r.last_success_at from reconciliation_runs r
    join marketplace_accounts a on a.id = r.account_id and a.workspace_id = r.workspace_id where r.workspace_id = ${workspaceId} order by a.display_name, a.id`)
  const { rows: ev } = await db.execute<{ account_id: string | null; job_type: string; reason_code: string; outcome: string; created_at: Date | string }>(sql`
    select account_id, job_type, reason_code, outcome, created_at from job_retry_events where workspace_id = ${workspaceId} order by created_at desc, id desc limit 15`)
  const { rows: rs } = await db.execute<{ events: number; deferred: number; exhausted: number }>(sql`
    select count(*)::int as events, count(*) filter (where outcome = 'deferred')::int as deferred, count(*) filter (where outcome in ('exhausted', 'non_retryable'))::int as exhausted
    from job_retry_events where workspace_id = ${workspaceId} and created_at >= now() - interval '1 day'`)

  return {
    now,
    jobs: {
      queued: jr.queued, running: jr.running, retrying: jr.retrying, failed: jr.failed, succeededLastDay: jr.ok_day, failedLastDay: jr.failed_day, dueWaiting: jr.due,
      oldestDueSeconds: jr.oldest === null ? null : Math.max(0, Math.round(jr.oldest)), longRunning: jr.long_running,
    },
    rateLimits,
    intents: { uncertain: i[0]!.uncertain, open: i[0]!.open, failedLastWeek: i[0]!.failed },
    notifications: { pending: n[0]!.pending, failed: n[0]!.failed, suppressed: n[0]!.suppressed, sentLastDay: n[0]!.sent },
    media: { filesPending: m[0]!.fp, filesFailed: m[0]!.ff, imagesPending: m[0]!.ip, imagesFailed: m[0]!.if_ },
    reconciliation: rec.map((r) => ({ accountId: r.account_id, accountName: r.name, lastCode: codeOrNull(r.last_code), lastFinishedAt: asDate(r.last_finished_at), lastSuccessAt: asDate(r.last_success_at) })),
    retries: ev.map((e) => ({ accountId: e.account_id, jobType: e.job_type, reasonCode: e.reason_code, outcome: e.outcome, occurredAt: new Date(e.created_at) })),
    retrySummary: { events: rs[0]!.events, deferred: rs[0]!.deferred, exhausted: rs[0]!.exhausted },
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Alerts (notifications) and failed photos

export type AlertRow = { id: string; kind: string; severity: string; deliveryState: string; attempts: number; createdAt: Date; deliveredAt: Date | null; errorCode: string | null; canResend: boolean }
export const ALERT_VIEWS = ['attention', 'all'] as const

export async function listAlerts(db: DbOrTx, q: { workspaceId: string; view?: (typeof ALERT_VIEWS)[number]; page?: number; pageSize?: number }): Promise<{ items: AlertRow[]; total: number; page: number; pageSize: number }> {
  const { page, pageSize, offset } = pageOf(q.page, q.pageSize)
  const attention = (q.view ?? 'all') === 'attention'
  const where = attention ? sql`n.workspace_id = ${q.workspaceId} and n.delivery_state in ('failed', 'suppressed', 'pending')` : sql`n.workspace_id = ${q.workspaceId}`
  const { rows } = await db.execute<{ id: string; kind: string; severity: string; delivery_state: string; attempts: number; created_at: Date | string; delivered_at: Date | string | null; last_error: string | null; total: number }>(sql`
    select n.id, n.kind, n.severity, n.delivery_state, n.attempts, n.created_at, n.delivered_at, n.last_error, count(*) over()::int as total
    from notifications n where ${where} order by n.created_at desc, n.id desc limit ${pageSize} offset ${offset}`)
  let total = rows[0]?.total ?? 0
  if (rows.length === 0 && offset > 0) total = (await db.execute<{ n: number }>(sql`select count(*)::int as n from notifications n where ${where}`)).rows[0]!.n
  return {
    items: rows.map((r) => ({
      id: r.id, kind: r.kind, severity: r.severity, deliveryState: r.delivery_state, attempts: r.attempts, createdAt: new Date(r.created_at), deliveredAt: asDate(r.delivered_at),
      errorCode: r.delivery_state === 'sent' ? null : fixedCode(r.last_error), canResend: r.delivery_state === 'failed' || r.delivery_state === 'suppressed',
    })),
    total, page, pageSize,
  }
}

export type FailedFileRow = { id: string; mediaKind: string; attempts: number; reason: string | null; updatedAt: Date; retryable: boolean }

/** Telegram files that failed (newest first, at most 20): the reason is a fixed code of the file-error vocabulary. */
export async function listFailedFiles(db: DbOrTx, workspaceId: string, limit = 20): Promise<FailedFileRow[]> {
  const { rows } = await db.execute<{ id: string; media_kind: string; attempts: number; last_error: string | null; updated_at: Date | string }>(sql`
    select id, media_kind, attempts, last_error, updated_at from telegram_files where workspace_id = ${workspaceId} and download_state = 'failed' order by updated_at desc, id desc limit ${Math.min(50, Math.max(1, limit))}`)
  return rows.map((r) => ({ id: r.id, mediaKind: r.media_kind, attempts: r.attempts, reason: fixedCode(r.last_error), updatedAt: new Date(r.updated_at), retryable: r.last_error !== null && RETRYABLE_REASON.test(r.last_error) }))
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Writes (explicit, owner triggered, audited in the same transaction)

export type AutomationActor = { workspaceId: string; userId: string; correlationId: string }
const actorOf = (a: AutomationActor) => ({ workspaceId: a.workspaceId, actor: { type: 'user' as const, userId: a.userId }, source: 'ui' as const, correlationId: a.correlationId })

export type RetryJobResult = { ok: true; jobId: string; correlationId: string | null } | { ok: false; code: JobRetryRefusal }

/**
 * Moves a failed job back to the queue. The conditions are `jobRetryDecision`'s; the job keeps its payload and its correlation id; the attempt counter restarts
 * (the job gets its full attempts again) and it runs now. Idempotent: the second call finds the job `queued` and answers `not_failed` without a write. A job that a
 * worker has locked is `job_busy`. One audit event in the same transaction.
 */
export async function retryJob(db: Db, input: AutomationActor & { jobId: string }): Promise<RetryJobResult> {
  return db.transaction(async (tx) => {
    // Serialise two owner clicks on the same row; the second sees `queued`.
    await tx.select({ id: jobRecords.id }).from(jobRecords).where(and(eq(jobRecords.id, input.jobId), eq(jobRecords.workspaceId, input.workspaceId))).for('update')
    const facts = await loadRetryFacts(tx, input.workspaceId, input.jobId)
    if (!facts) return { ok: false as const, code: 'not_found' as const }
    const decision = retryAllowed(facts)
    if (!decision.allowed) return { ok: false as const, code: decision.code }
    const { rows } = await tx.execute<{ id: string }>(sql`select id::text as id from ${sql.identifier(GRAPHILE_SCHEMA)}.reschedule_jobs(ARRAY[${facts.queueJobId}::bigint], run_at => now(), attempts => 0)`)
    if (rows.length === 0) return { ok: false as const, code: 'job_busy' as const } // locked between the read and the update
    await tx.update(jobRecords)
      .set({ status: 'queued', attempts: 0, runAt: sql`now()`, startedAt: null, finishedAt: null, lastError: null, version: sql`${jobRecords.version} + 1` })
      .where(and(eq(jobRecords.id, input.jobId), eq(jobRecords.workspaceId, input.workspaceId), eq(jobRecords.status, 'failed')))
    await recordAudit(tx, { ...actorOf(input), action: 'automation.job.retry', targetType: 'job_record', targetId: input.jobId, change: { jobType: facts.jobType, attemptsBefore: facts.attempts } })
    return { ok: true as const, jobId: input.jobId, correlationId: facts.correlationId }
  })
}

export type ResendAlertResult = { ok: true; resent: boolean } | { ok: false; code: 'not_found' }
export async function resendAlert(db: Db, input: AutomationActor & { notificationId: string }): Promise<ResendAlertResult> {
  return db.transaction(async (tx) => {
    try {
      const { resent } = await resendNotification(tx as Tx, input.workspaceId, input.notificationId)
      if (resent) await recordAudit(tx, { ...actorOf(input), action: 'automation.alert.resend', targetType: 'notification', targetId: input.notificationId, change: {} })
      return { ok: true as const, resent }
    } catch (error) {
      if (error instanceof NotificationStoreError && error.code === 'not_found') return { ok: false as const, code: 'not_found' as const }
      throw error
    }
  })
}

export type RetryFileResult = { ok: true } | { ok: false; code: 'not_found' | 'not_failed' | 'not_retryable' }
export async function retryFailedFile(db: Db, input: AutomationActor & { fileId: string }): Promise<RetryFileResult> {
  return db.transaction(async (tx) => {
    const r = await retryTelegramFile(tx, input.workspaceId, input.fileId)
    if (r !== 'enqueued') return { ok: false as const, code: r }
    await recordAudit(tx, { ...actorOf(input), action: 'automation.file.retry', targetType: 'telegram_file', targetId: input.fileId, change: {} })
    return { ok: true as const }
  })
}

export type RepairKind = 'job_ledger' | 'media' | 'notifications'
export type RepairResult = { kind: RepairKind; counts: Record<string, number> }

/** Compares the job ledger with the queue and repairs the differences (`reconcileJobLedger`). Never re-enqueues a lost job (its payload is not kept). */
export async function repairJobLedger(db: Db, input: AutomationActor): Promise<RepairResult> {
  const r: ReconcileResult = await reconcileJobLedger(db)
  const counts = { lost: r.lost.length, exhausted: r.failedFromQueue.length, requeued: r.requeued.length, adopted: r.adopted.length, untracked: r.untracked.length }
  await recordAudit(db, { ...actorOf(input), action: 'automation.repair.job_ledger', targetType: 'workspace', targetId: input.workspaceId, change: counts })
  return { kind: 'job_ledger', counts }
}

/** Gives a fresh job to media stranded without one (`reconcileStrandedMedia`, minimum age 60 s). */
export async function repairMedia(db: Db, input: AutomationActor): Promise<RepairResult> {
  const r = await reconcileStrandedMedia(db)
  const counts = { downloads: r.downloads.length, derives: r.derives.length }
  await recordAudit(db, { ...actorOf(input), action: 'automation.repair.media', targetType: 'workspace', targetId: input.workspaceId, change: counts })
  return { kind: 'media', counts }
}

/** Gives a new send job to pending notifications that have none (`reconcilePendingNotifications`). */
export async function repairNotifications(db: Db, input: AutomationActor): Promise<RepairResult> {
  const n = await reconcilePendingNotifications(db)
  const counts = { notifications: n }
  await recordAudit(db, { ...actorOf(input), action: 'automation.repair.notifications', targetType: 'workspace', targetId: input.workspaceId, change: counts })
  return { kind: 'notifications', counts }
}

