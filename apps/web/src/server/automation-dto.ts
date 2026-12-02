// Wire types of the automation centre (task OPS01, docs/ui-data-contract.md *Automation centre*). Pure: types and mappers only. Dates are ISO strings; every state,
// reason and refusal is a stable CODE (the screen maps it to a sentence); there is never a payload, a title, a buyer reference, a chat id, a token or provider text.
import type {
  AlertRow, AutomationOverview, CorrelationView, FailedFileRow, JobDetailRow, JobHistoryRow, RepairResult, RetryJobResult,
} from '@marketplace/db'
import type { JobRetryRefusal } from '@marketplace/domain'
import type { HealthDto } from './operations-dto'

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())

export type JobDto = {
  id: string
  jobType: string
  status: string
  attempts: number
  maxAttempts: number
  priority: number
  runAt: string
  startedAt: string | null
  finishedAt: string | null
  createdAt: string
  correlationId: string | null
  /** The marketplace account the job belongs to (its name is the owner's own label). */
  account: { id: string; name: string } | null
  hasIntent: boolean
  /** Fixed code of the last failure (`failed`, or waiting to retry); null otherwise. */
  errorCode: string | null
  waitingSeconds: number | null
}
export const toJobDto = (j: JobHistoryRow): JobDto => ({
  id: j.id, jobType: j.jobType, status: j.status, attempts: j.attempts, maxAttempts: j.maxAttempts, priority: j.priority, runAt: j.runAt.toISOString(), startedAt: iso(j.startedAt), finishedAt: iso(j.finishedAt),
  createdAt: j.createdAt.toISOString(), correlationId: j.correlationId, account: j.account, hasIntent: j.hasIntent, errorCode: j.errorCode, waitingSeconds: j.waitingSeconds,
})
export type JobListDto = { items: JobDto[]; total: number; page: number; pageSize: number }

export type RetryAllowedDto = { allowed: true } | { allowed: false; code: JobRetryRefusal }
export type JobDetailDto = {
  job: JobDto
  retry: RetryAllowedDto
  retries: { id: string; attempt: number; maxAttempts: number; reasonCode: string; outcome: string; nextRunAt: string | null; occurredAt: string }[]
  intent: { id: string; operationType: string; status: string; attempts: number; errorCode: string | null; completedAt: string | null } | null
}
export const toJobDetailDto = (d: JobDetailRow): JobDetailDto => ({
  job: toJobDto(d.job), retry: d.retry,
  retries: d.retries.map((r) => ({ id: r.id, attempt: r.attempt, maxAttempts: r.maxAttempts, reasonCode: r.reasonCode, outcome: r.outcome, nextRunAt: iso(r.nextRunAt), occurredAt: r.occurredAt.toISOString() })),
  intent: d.intent ? { ...d.intent, completedAt: iso(d.intent.completedAt) } : null,
})

export type CorrelationDto = {
  correlationId: string
  jobs: JobDto[]
  intents: { id: string; operationType: string; status: string; attempts: number; errorCode: string | null }[]
  audit: { id: string; action: string; actorType: string; targetType: string; occurredAt: string }[]
  notifications: { id: string; kind: string; severity: string; deliveryState: string; createdAt: string }[]
}
export const toCorrelationDto = (c: CorrelationView): CorrelationDto => ({
  correlationId: c.correlationId, jobs: c.jobs.map(toJobDto), intents: c.intents,
  audit: c.audit.map((a) => ({ ...a, occurredAt: a.occurredAt.toISOString() })),
  notifications: c.notifications.map((n) => ({ ...n, createdAt: n.createdAt.toISOString() })),
})

export type AlertDto = { id: string; kind: string; severity: string; deliveryState: string; attempts: number; createdAt: string; deliveredAt: string | null; errorCode: string | null; canResend: boolean }
export type AlertListDto = { items: AlertDto[]; total: number; page: number; pageSize: number }
export const toAlertDto = (a: AlertRow): AlertDto => ({ ...a, createdAt: a.createdAt.toISOString(), deliveredAt: iso(a.deliveredAt) })

export type FailedFileDto = { id: string; mediaKind: string; attempts: number; reason: string | null; updatedAt: string; retryable: boolean }
export const toFailedFileDto = (f: FailedFileRow): FailedFileDto => ({ ...f, updatedAt: f.updatedAt.toISOString() })

/** What needs the owner, derived from the counts (the codes the screen words). `count` is how many things. */
export const AUTOMATION_ATTENTION_CODES = ['jobs_failed', 'queue_lag', 'jobs_stuck', 'intents_uncertain', 'alerts_failed', 'photos_failed', 'rate_limited'] as const
export type AutomationAttentionCode = (typeof AUTOMATION_ATTENTION_CODES)[number]
export type AutomationAttentionDto = { code: AutomationAttentionCode; severity: 'critical' | 'warning' | 'info'; count: number }

export type AutomationOverviewDto = {
  checkedAt: string
  /** Worker, Telegram, backup, recovery and sync health (the same facts as the Settings screen and the banner). */
  health: HealthDto
  attention: AutomationAttentionDto[]
  jobs: AutomationOverview['jobs']
  rateLimits: { accountId: string; accountName: string; code: string; until: string; consecutive: number }[]
  intents: AutomationOverview['intents']
  notifications: AutomationOverview['notifications']
  media: AutomationOverview['media']
  reconciliation: { accountId: string; accountName: string; lastCode: string | null; lastFinishedAt: string | null; lastSuccessAt: string | null }[]
  retries: { accountId: string | null; jobType: string; reasonCode: string; outcome: string; occurredAt: string }[]
  retrySummary: AutomationOverview['retrySummary']
}

/** A queue that has had a due job waiting this long is behind (the worker polls every few seconds; a serial queue may legitimately wait a little). */
export const QUEUE_LAG_ALERT_SECONDS = 300

export function automationAttention(o: AutomationOverview): AutomationAttentionDto[] {
  const out: AutomationAttentionDto[] = []
  if (o.jobs.failed > 0) out.push({ code: 'jobs_failed', severity: 'critical', count: o.jobs.failed })
  if (o.intents.uncertain > 0) out.push({ code: 'intents_uncertain', severity: 'critical', count: o.intents.uncertain })
  if (o.jobs.oldestDueSeconds !== null && o.jobs.oldestDueSeconds >= QUEUE_LAG_ALERT_SECONDS) out.push({ code: 'queue_lag', severity: 'warning', count: o.jobs.dueWaiting })
  if (o.jobs.longRunning > 0) out.push({ code: 'jobs_stuck', severity: 'warning', count: o.jobs.longRunning })
  if (o.notifications.failed > 0) out.push({ code: 'alerts_failed', severity: 'warning', count: o.notifications.failed })
  const photos = o.media.filesFailed + o.media.imagesFailed
  if (photos > 0) out.push({ code: 'photos_failed', severity: 'warning', count: photos })
  if (o.rateLimits.length > 0) out.push({ code: 'rate_limited', severity: 'info', count: o.rateLimits.length })
  return out
}

export const toOverviewDto = (o: AutomationOverview, health: HealthDto): AutomationOverviewDto => ({
  checkedAt: o.now.toISOString(), health, attention: automationAttention(o), jobs: o.jobs,
  rateLimits: o.rateLimits.map((r) => ({ accountId: r.accountId, accountName: r.accountName, code: r.code, until: r.until.toISOString(), consecutive: r.consecutive })),
  intents: o.intents, notifications: o.notifications, media: o.media,
  reconciliation: o.reconciliation.map((r) => ({ ...r, lastFinishedAt: iso(r.lastFinishedAt), lastSuccessAt: iso(r.lastSuccessAt) })),
  retries: o.retries.map((r) => ({ ...r, occurredAt: r.occurredAt.toISOString() })),
  retrySummary: o.retrySummary,
})

export type RetryJobResultDto = { ok: true; jobId: string; correlationId: string | null } | { ok: false; code: JobRetryRefusal }
export const toRetryJobResultDto = (r: RetryJobResult): RetryJobResultDto => r
export type ResendAlertResultDto = { ok: true; resent: boolean } | { ok: false; code: 'not_found' }
export type RetryFileResultDto = { ok: true } | { ok: false; code: 'not_found' | 'not_failed' | 'not_retryable' }
export type RepairResultDto = RepairResult
