import { createServerFn } from '@tanstack/react-start'
import { getDb, type WorkspaceInfo } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as A from './automation.core'
import { correlationInput, fileIdInput, jobIdInput, listAlertsInput, listJobsInput, notificationIdInput, repairInput } from './automation-schemas'
import { requireWorkspace } from './workspace-middleware'

// Automation centre (task OPS01). Contract: docs/ui-data-contract.md (*Automation centre*). EVERY function lists requireAuth AND requireWorkspace (test/server-fn-guard.test.ts
// fails otherwise); the workspace is `context.workspace`, never input. No function calls a marketplace or Telegram: the writes hand work back to the queue (the worker does it)
// or repair bookkeeping, each owner triggered, idempotent and audited.

const ctxOf = (context: { user: { id: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, workspace: context.workspace })

/** The status dashboard: queue, lag, failures, rate limits, open intents, alerts, media, reconciliation, retries and the health facts. */
export const getAutomationOverview = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(({ context }) => mapErrors('getAutomationOverview', async () => A.getAutomationOverviewCore(getDb(), ctxOf(context))))

/** Job history from the application ledger, filtered and paged. Codes only. */
export const listJobs = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listJobsInput)
  .handler(({ data, context }) => mapErrors('listJobs', async () => A.listJobsCore(getDb(), ctxOf(context), data)))

/** One job with its retry history, its operation intent and whether the owner may retry it now. */
export const getJobDetail = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(jobIdInput)
  .handler(({ data, context }) => mapErrors('getJobDetail', async () => A.getJobDetailCore(getDb(), ctxOf(context), data.jobId)))

/** Everything one correlation id links: jobs, operation intents, audit events (names only) and notifications. */
export const getCorrelation = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(correlationInput)
  .handler(({ data, context }) => mapErrors('getCorrelation', async () => A.getCorrelationCore(getDb(), ctxOf(context), data.correlationId)))

/** Notifications (alerts to the owner) with their delivery state. */
export const listAlerts = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listAlertsInput)
  .handler(({ data, context }) => mapErrors('listAlerts', async () => A.listAlertsCore(getDb(), ctxOf(context), data)))

/** Telegram files that failed to download, with a fixed reason code. */
export const listFailedFiles = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(({ context }) => mapErrors('listFailedFiles', async () => A.listFailedFilesCore(getDb(), ctxOf(context))))

/** Safe retry of one failed job (see jobRetryDecision). A refusal is `{ ok: false, code }`. */
export const retryJob = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(jobIdInput)
  .handler(({ data, context }) => mapErrors('retryJob', async () => A.retryJobCore(getDb(), ctxOf(context), data.jobId)))

/** Sends a failed or suppressed notification again. */
export const resendAlert = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(notificationIdInput)
  .handler(({ data, context }) => mapErrors('resendAlert', async () => A.resendAlertCore(getDb(), ctxOf(context), data.notificationId)))

/** Tries a failed Telegram file again (only a failure of the transient kind). */
export const retryFailedFile = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(fileIdInput)
  .handler(({ data, context }) => mapErrors('retryFailedFile', async () => A.retryFailedFileCore(getDb(), ctxOf(context), data.fileId)))

/** Runs one repair (job ledger against the queue, stranded media, stranded notifications). Idempotent; the reply has counts only. */
export const runRepair = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(repairInput)
  .handler(({ data, context }) => mapErrors('runRepair', async () => A.runRepairCore(getDb(), ctxOf(context), data)))
