// Automation centre functions without TanStack Start, so Vitest runs them against real PostgreSQL (same layering as sales.core.ts). `ctx` comes from the middleware,
// never from input. Nothing here calls a marketplace, Telegram or the filesystem: a retry hands a failed job back to the queue and the worker does the rest.
import { randomUUID } from 'node:crypto'
import {
  getCorrelation, getJobDetail, listAlerts, listFailedFiles, listJobHistory, readAutomationOverview, repairJobLedger, repairMedia, repairNotifications, resendAlert, retryFailedFile, retryJob,
  type Db,
} from '@marketplace/db'
import type { z } from 'zod'
import type { Ctx } from './ctx'
import {
  toAlertDto, toCorrelationDto, toFailedFileDto, toJobDetailDto, toJobDto, toOverviewDto, type AlertListDto, type AutomationOverviewDto, type CorrelationDto, type FailedFileDto, type JobDetailDto, type JobListDto,
  type RepairResultDto, type ResendAlertResultDto, type RetryFileResultDto, type RetryJobResultDto,
} from './automation-dto'
import { getHealthCore } from './operations.core'
import { PublicError } from './public-errors'
import type { listAlertsInput, listJobsInput, repairInput } from './automation-schemas'

const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
const actor = (ctx: Ctx) => ({ workspaceId: ctx.workspace.id, userId: ctx.userId, correlationId: randomUUID() })

export async function getAutomationOverviewCore(db: Db, ctx: Ctx): Promise<AutomationOverviewDto> {
  const [overview, health] = await Promise.all([readAutomationOverview(db, ctx.workspace.id), getHealthCore(db, ctx)])
  return toOverviewDto(overview, health)
}

export async function listJobsCore(db: Db, ctx: Ctx, input: z.output<typeof listJobsInput>): Promise<JobListDto> {
  const r = await listJobHistory(db, { workspaceId: ctx.workspace.id, ...defined(input) })
  return { items: r.items.map(toJobDto), total: r.total, page: r.page, pageSize: r.pageSize }
}

export async function getJobDetailCore(db: Db, ctx: Ctx, jobId: string): Promise<JobDetailDto> {
  const d = await getJobDetail(db, ctx.workspace.id, jobId)
  if (!d) throw new PublicError('not_found', 404)
  return toJobDetailDto(d)
}

export async function getCorrelationCore(db: Db, ctx: Ctx, correlationId: string): Promise<CorrelationDto> {
  const c = await getCorrelation(db, ctx.workspace.id, correlationId)
  if (!c) throw new PublicError('not_found', 404)
  return toCorrelationDto(c)
}

export async function listAlertsCore(db: Db, ctx: Ctx, input: z.output<typeof listAlertsInput>): Promise<AlertListDto> {
  const r = await listAlerts(db, { workspaceId: ctx.workspace.id, ...defined(input) })
  return { items: r.items.map(toAlertDto), total: r.total, page: r.page, pageSize: r.pageSize }
}

export async function listFailedFilesCore(db: Db, ctx: Ctx): Promise<FailedFileDto[]> {
  return (await listFailedFiles(db, ctx.workspace.id)).map(toFailedFileDto)
}

/** Safe retry of one failed job: only what `jobRetryDecision` allows; a refusal is `{ ok: false, code }` and writes nothing. */
export async function retryJobCore(db: Db, ctx: Ctx, jobId: string): Promise<RetryJobResultDto> {
  return retryJob(db, { ...actor(ctx), jobId })
}
export async function resendAlertCore(db: Db, ctx: Ctx, notificationId: string): Promise<ResendAlertResultDto> {
  return resendAlert(db, { ...actor(ctx), notificationId })
}
export async function retryFailedFileCore(db: Db, ctx: Ctx, fileId: string): Promise<RetryFileResultDto> {
  return retryFailedFile(db, { ...actor(ctx), fileId })
}
export async function runRepairCore(db: Db, ctx: Ctx, input: z.output<typeof repairInput>): Promise<RepairResultDto> {
  const a = actor(ctx)
  return input.kind === 'job_ledger' ? repairJobLedger(db, a) : input.kind === 'media' ? repairMedia(db, a) : repairNotifications(db, a)
}
