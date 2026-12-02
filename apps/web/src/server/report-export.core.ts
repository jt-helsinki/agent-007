// Report export functions without TanStack Start, so Vitest runs them against real PostgreSQL and a real temp directory (task RPT03). The server
// functions in report-exports.ts add the middleware (requireAuth + requireWorkspace) and validation; the download route adds routeContext. `ctx` comes
// from the middleware, never from input. A request only QUEUES the generation (the worker re-runs `runReport` with the stored scope); this file never
// computes a figure and never reads a file except in `serveExportCore`, which looks the export up by id AND workspace first.
import { createReportExport, getReportExport, listReportExports, ReportExportError, type Db } from '@marketplace/db'
import { attachmentDisposition, EXPORT_MIME, exportDownloadName } from '@marketplace/domain'
import { StorageError, type Storage } from '@marketplace/storage'
import type { Readable } from 'node:stream'
import type { z } from 'zod'
import type { Ctx } from './ctx'
import { PublicError } from './public-errors'
import { toReportExportDto, type ReportExportDto } from './report-export-dto'
import type { getReportExportInput, listReportExportsInput, requestReportExportInput } from './report-export-schemas'

const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

/** HTTP status of each expected refusal; the code itself is the message the client sees. */
const STATUS: Record<ReportExportError['code'], number> = {
  not_found: 404, too_many_open: 409, invalid_metrics: 422, invalid_timezone: 422, invalid_date: 422, range_reversed: 422, range_too_long: 422, invalid_date_basis: 422,
  invalid_currency: 422, invalid_account: 422, invalid_group: 422, invalid_category: 422,
}

export async function requestReportExportCore(db: Db, ctx: Ctx, input: z.output<typeof requestReportExportInput>): Promise<ReportExportDto> {
  try {
    const { scope } = input
    const row = await createReportExport(db, {
      workspaceId: ctx.workspace.id, actorUserId: ctx.userId, format: input.format, ...(input.metricIds ? { metricIds: input.metricIds } : {}),
      scope: { from: scope.from, to: scope.to, ...defined({ timezone: scope.timezone, dateBasis: scope.dateBasis, currency: scope.currency, accountIds: scope.accountIds, category: scope.category, groupBy: scope.groupBy }) },
    })
    return toReportExportDto(row)
  } catch (error) {
    if (error instanceof ReportExportError) throw new PublicError(error.code, STATUS[error.code])
    throw error
  }
}

export async function listReportExportsCore(db: Db, ctx: Ctx, input: z.output<typeof listReportExportsInput>): Promise<{ exports: ReportExportDto[] }> {
  const now = new Date()
  return { exports: (await listReportExports(db, ctx.workspace.id, input.limit)).map((row) => toReportExportDto(row, now)) }
}

export async function getReportExportCore(db: Db, ctx: Ctx, input: z.output<typeof getReportExportInput>): Promise<ReportExportDto> {
  const row = await getReportExport(db, ctx.workspace.id, input.id)
  if (!row) throw new PublicError('not_found', 404)
  return toReportExportDto(row)
}

export type ServeExportResult =
  | { status: 200; headers: Record<string, string>; stream: Readable }
  | { status: 404 | 409 | 410; code: 'not_found' | 'not_ready' | 'failed' | 'expired' }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The ONLY way an export file leaves the server (GET /api/exports/<id>): the row is looked up by id AND workspace (an unknown id and a foreign one are
 * both 404), the key and size come from the row, never from the request. Not finished: 409 `not_ready` (or `failed`); expired (status, or past its
 * expiry whether the sweep has run or not): 410. The file is re-hashed while it is opened (`verifySha256`); a missing or altered file is NOT a 404: it is
 * an inconsistency, thrown (the route logs the cause and answers 500). Always an attachment, never sniffed, never cached.
 */
export async function serveExportCore(deps: { db: Db; storage: Storage }, ctx: Ctx, id: string, now: Date = new Date()): Promise<ServeExportResult> {
  if (!UUID.test(id)) return { status: 404, code: 'not_found' }
  const row = await getReportExport(deps.db, ctx.workspace.id, id)
  if (!row) return { status: 404, code: 'not_found' }
  if (row.status === 'failed') return { status: 409, code: 'failed' }
  if (row.status === 'expired') return { status: 410, code: 'expired' }
  if (row.status !== 'ready') return { status: 409, code: 'not_ready' }
  if (row.expiresAt === null || row.expiresAt.getTime() <= now.getTime()) return { status: 410, code: 'expired' }
  if (row.storageKey === null || row.sha256 === null || row.bytes === null) throw new Error('ready export without a file')
  if (!row.storageKey.startsWith(`exports/${row.workspaceId}/`)) throw new StorageError('invalid_key')
  const { stream } = await deps.storage.get(row.storageKey, { verifySha256: row.sha256 })
  return {
    status: 200,
    stream,
    headers: {
      'Content-Type': EXPORT_MIME[row.format],
      'Content-Length': String(row.bytes),
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': attachmentDisposition(exportDownloadName(row.scope, row.format)),
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  }
}
