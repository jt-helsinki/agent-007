// Fictional fixtures and a fake server layer for the Automation UI tests (never imported by production code).
import { vi } from 'vitest'
import type { AutomationApi } from '../../src/lib/automation-api'
import type { AlertDto, AutomationOverviewDto, CorrelationDto, FailedFileDto, JobDetailDto, JobDto, JobListDto } from '../../src/server/automation-dto'

export const aid = {
  job: (n: number) => `70000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
  acc: (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
  note: (n: number) => `80000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
  file: (n: number) => `90000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
}
const T = '2026-11-20T10:30:00.000Z'

export const job = (n: number, over: Partial<JobDto> = {}): JobDto => ({
  id: aid.job(n), jobType: 'orders.poll_account', status: 'failed', attempts: 3, maxAttempts: 3, priority: 0, runAt: T, startedAt: T, finishedAt: T, createdAt: T, correlationId: `sale-${n}`,
  account: { id: aid.acc(1), name: 'Harbour Market' }, hasIntent: false, errorCode: 'rate_limited', waitingSeconds: null, ...over,
})
export const mixedJobs = (): JobDto[] => [
  job(1),
  job(2, { jobType: 'listing.delist', hasIntent: true, errorCode: 'timeout_after_write', correlationId: 'sale-2' }),
  job(3, { jobType: 'media.derive_image', status: 'queued', attempts: 1, finishedAt: null, errorCode: 'handler_error', account: null, correlationId: null, waitingSeconds: 40 }),
  job(4, { jobType: 'notifications.send', status: 'running', attempts: 1, finishedAt: null, errorCode: null, account: null }),
  job(5, { jobType: 'some.future_task', status: 'weird_new_state', errorCode: 'brand_new_code', account: null }),
]
export const jobList = (items: JobDto[], over: Partial<JobListDto> = {}): JobListDto => ({ items, total: items.length, page: 1, pageSize: 25, ...over })

export const detail = (over: Partial<JobDetailDto> = {}): JobDetailDto => ({
  job: job(1),
  retry: { allowed: true },
  retries: [
    { id: 'r1', attempt: 2, maxAttempts: 3, reasonCode: 'rate_limited', outcome: 'retry_scheduled', nextRunAt: T, occurredAt: T },
    { id: 'r2', attempt: 3, maxAttempts: 3, reasonCode: 'rate_limited', outcome: 'exhausted', nextRunAt: null, occurredAt: T },
  ],
  intent: null,
  ...over,
})
export const correlation = (): CorrelationDto => ({
  correlationId: 'sale-1',
  jobs: [job(1), job(4, { jobType: 'notifications.send', status: 'succeeded', errorCode: null })],
  intents: [{ id: 'i1', operationType: 'listing.delist', status: 'uncertain', attempts: 2, errorCode: 'timeout_after_write' }],
  audit: [{ id: 'a1', action: 'sale.commit', actorType: 'worker', targetType: 'order_line', occurredAt: T }, { id: 'a2', action: 'a.future_action', actorType: 'robot', targetType: 'x', occurredAt: T }],
  notifications: [{ id: aid.note(1), kind: 'order_conflict', severity: 'critical', deliveryState: 'sent', createdAt: T }],
})

export const calm = (over: Partial<AutomationOverviewDto> = {}): AutomationOverviewDto => ({
  checkedAt: T,
  health: {
    checkedAt: T, worker: { state: 'ok', lastBeatAt: T, ageSeconds: 12, version: '1' }, telegram: { state: 'running', lastPollAt: T, lastErrorCode: null, updatedAt: T, accepted: 3, dropped: 0, skipped: 0, allowlistCount: 1 },
    backup: { state: 'ok', finishedAt: T, ageHours: 3, stage: 'done', check: 'structure' }, recovery: { active: false, since: null },
    sync: { accounts: [{ accountId: aid.acc(1), accountName: 'Harbour Market', scope: 'orders', state: 'ok', ageSeconds: 90, thresholdSeconds: 600, cause: null, needsReconnect: false, lastSuccessAt: T }] }, reasons: [],
  },
  attention: [],
  jobs: { queued: 2, running: 1, retrying: 0, failed: 0, succeededLastDay: 40, failedLastDay: 0, dueWaiting: 0, oldestDueSeconds: null, longRunning: 0 },
  rateLimits: [], intents: { uncertain: 0, open: 1, failedLastWeek: 0 }, notifications: { pending: 0, failed: 0, suppressed: 0, sentLastDay: 4 }, media: { filesPending: 0, filesFailed: 0, imagesPending: 0, imagesFailed: 0 },
  reconciliation: [{ accountId: aid.acc(1), accountName: 'Harbour Market', lastCode: 'ok', lastFinishedAt: T, lastSuccessAt: T }],
  retries: [], retrySummary: { events: 0, deferred: 0, exhausted: 0 }, ...over,
})
export const troubled = (): AutomationOverviewDto => calm({
  health: { ...calm().health, worker: { state: 'stale', lastBeatAt: T, ageSeconds: 600, version: '1' }, sync: { accounts: [{ ...calm().health.sync.accounts[0]!, state: 'stale', ageSeconds: 4000, needsReconnect: true }, { ...calm().health.sync.accounts[0]!, scope: 'reconcile', state: 'provider_delay', accountId: aid.acc(2), accountName: 'Craft Corner' }] }, reasons: [{ code: 'worker_stale', title: 'The background worker is not responding', detail: 'Photos from Telegram and notifications wait until it runs again.' }] },
  attention: [
    { code: 'jobs_failed', severity: 'critical', count: 2 }, { code: 'intents_uncertain', severity: 'critical', count: 1 }, { code: 'queue_lag', severity: 'warning', count: 3 },
    { code: 'alerts_failed', severity: 'warning', count: 1 }, { code: 'photos_failed', severity: 'warning', count: 2 }, { code: 'rate_limited', severity: 'info', count: 1 }, { code: 'brand_new', severity: 'warning', count: 1 } as never,
  ],
  jobs: { queued: 9, running: 1, retrying: 2, failed: 2, succeededLastDay: 40, failedLastDay: 1, dueWaiting: 3, oldestDueSeconds: 900, longRunning: 0 },
  rateLimits: [{ accountId: aid.acc(2), accountName: 'Craft Corner', code: 'rate_limited', until: '2026-11-20T10:40:00.000Z', consecutive: 3 }],
  intents: { uncertain: 1, open: 2, failedLastWeek: 1 }, notifications: { pending: 1, failed: 1, suppressed: 1, sentLastDay: 0 }, media: { filesPending: 1, filesFailed: 1, imagesPending: 0, imagesFailed: 1 },
  reconciliation: [{ accountId: aid.acc(1), accountName: 'Harbour Market', lastCode: 'partial', lastFinishedAt: T, lastSuccessAt: null }, { accountId: aid.acc(2), accountName: 'Craft Corner', lastCode: 'something_new', lastFinishedAt: null, lastSuccessAt: null }],
  retries: [{ accountId: aid.acc(1), jobType: 'orders.poll_account', reasonCode: 'rate_limited', outcome: 'deferred', occurredAt: T }, { accountId: null, jobType: 'x.y', reasonCode: 'new_reason', outcome: 'new_outcome', occurredAt: T }],
  retrySummary: { events: 2, deferred: 1, exhausted: 0 },
})

export const alert = (n: number, over: Partial<AlertDto> = {}): AlertDto => ({ id: aid.note(n), kind: 'product_received', severity: 'info', deliveryState: 'failed', attempts: 4, createdAt: T, deliveredAt: null, errorCode: 'unknown', canResend: true, ...over })
export const alertList = (items: AlertDto[]) => ({ items, total: items.length, page: 1, pageSize: 25 })
export const failedFile = (n: number, over: Partial<FailedFileDto> = {}): FailedFileDto => ({ id: aid.file(n), mediaKind: 'image', attempts: 8, reason: 'network', updatedAt: T, retryable: true, ...over })

export type Fake = { [K in keyof AutomationApi]: ReturnType<typeof vi.fn> & AutomationApi[K] }
export function fakeAutomationApi(over: Partial<AutomationApi> = {}): Fake {
  const api = {
    overview: vi.fn(async () => calm()),
    jobs: vi.fn(async () => jobList([])),
    job: vi.fn(async () => detail()),
    correlation: vi.fn(async () => correlation()),
    alerts: vi.fn(async () => alertList([])),
    failedFiles: vi.fn(async () => []),
    retryJob: vi.fn(async () => ({ ok: true as const, jobId: aid.job(1), correlationId: 'sale-1' })),
    resendAlert: vi.fn(async () => ({ ok: true as const, resent: true })),
    retryFile: vi.fn(async () => ({ ok: true as const })),
    repair: vi.fn(async (kind: string) => ({ kind, counts: { lost: 0 } }) as never),
    ...over,
  }
  return api as unknown as Fake
}
