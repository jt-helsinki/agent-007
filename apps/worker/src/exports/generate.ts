// Report export generation (task RPT03): ONE export row -> one private file. The figures come from `runReport` re-run with the row's stored, validated
// scope (never from the browser and never from a cache), the file is rendered in memory (rows and bytes are capped, the worker has 768m) and written
// with `storage.put` under a key made from the export id. Failure policy (no swallowed errors): every failure ends in `failed` with ONE fixed code
// the owner sees, or in a retry that is visible in the job ledger; the cause is logged as the error class and code only (never a message, which could
// quote a category or an account name); a partly written file is removed before anything else happens.
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import {
  claimReportExport, describeError, markReportExportFailed, markReportExportReady, NonRetryableError, releaseReportExport, ReportError, runReport, workspaces,
  type ExportClaimResult, type ReportExportRow,
} from '@marketplace/db'
import { EXPORT_EXTENSION, EXPORT_MAX_BYTES, type ExportErrorCode } from '@marketplace/domain'
import { exportKey, StorageError, type Storage } from '@marketplace/storage'
import type { TaskContext } from '../tasks/types.ts'
import { buildExportDocument, ExportTooLargeError, type ExportDocument } from './document.ts'
import { renderCsv } from './csv.ts'
import { renderPdf } from './pdf.ts'
import { renderXlsx } from './xlsx.ts'

export function renderExport(row: Pick<ReportExportRow, 'format'>, doc: ExportDocument, generatedAt: string): Buffer {
  switch (row.format) {
    case 'csv': return renderCsv(doc)
    case 'xlsx': return renderXlsx(doc, generatedAt)
    case 'pdf': return renderPdf(doc, generatedAt)
  }
}

class StorageNotConfiguredError extends Error {
  constructor() {
    super('storage is not configured')
    this.name = 'StorageNotConfiguredError'
  }
}

/** Maps a failure to the fixed code the owner sees and whether a retry can help. Exported for tests. */
export function classifyExportFailure(error: unknown): { code: ExportErrorCode; retryable: boolean } {
  if (error instanceof ReportError) return { code: 'report_refused', retryable: false }
  if (error instanceof ExportTooLargeError) return { code: 'too_large', retryable: false }
  if (error instanceof StorageNotConfiguredError) return { code: 'storage_not_configured', retryable: true }
  if (error instanceof StorageError) return { code: error.code === 'too_large' ? 'too_large' : 'storage_write_failed', retryable: error.code !== 'too_large' }
  return { code: 'generation_failed', retryable: true }
}

/**
 * The cause for the log: the error class and a short code only, and the same for a wrapped cause (the database driver's error sits under the ORM's: `DrizzleQueryError code=unknown
 * cause=error/XX000`). The message may hold SQL parameters or owner text, so it is never printed.
 */
export function causeOf(error: unknown): string {
  const part = (e: unknown): { name: string; code: string } => {
    const name = e instanceof Error && /^\w{1,60}$/.test(e.name) ? e.name : 'Error'
    const raw = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined
    return { name, code: typeof raw === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(raw) ? raw : 'unknown' }
  }
  const top = part(error)
  const cause = error instanceof Error ? error.cause : undefined
  const inner = cause instanceof Error ? part(cause) : null
  return `${top.name} code=${top.code}${inner ? ` cause=${inner.name}/${inner.code}` : ''}`
}

export async function generateExport(payload: { workspaceId: string; exportId: string }, context: TaskContext): Promise<void> {
  const { db, services, log, attempt, maxAttempts } = context
  const claim: ExportClaimResult = await claimReportExport(db, payload.workspaceId, payload.exportId)
  if (claim.kind === 'missing') throw new NonRetryableError('export row not found')
  if (claim.kind === 'done') {
    log(`export is already ${claim.status}: nothing to do`) // a redelivery: no second file
    return
  }
  const row = claim.row
  const key = exportKey({ workspaceId: row.workspaceId, exportId: row.id, ext: EXPORT_EXTENSION[row.format] })
  const storage: Storage | null = services.storage
  try {
    if (!storage) throw new StorageNotConfiguredError()
    const run = await runReport(db, row.workspaceId, row.scope, row.metricIds)
    const [workspace] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, row.workspaceId))
    const generatedAt = new Date().toISOString()
    const doc = buildExportDocument({ exportId: row.id, format: row.format, generatedAt, workspaceName: workspace?.name ?? '', run, metricIds: row.metricIds })
    const bytes = renderExport(row, doc, generatedAt)
    if (bytes.length > EXPORT_MAX_BYTES) throw new ExportTooLargeError()
    if (context.abortSignal.aborted) throw new Error('worker is shutting down')
    // A previous attempt may have died after writing: the row is not ready, so nobody can be reading this key. Remove it so the new content is stored.
    await storage.delete(key)
    const stored = await storage.put(key, bytes, { maxBytes: EXPORT_MAX_BYTES, expectedSha256: createHash('sha256').update(bytes).digest('hex') })
    const ready = await markReportExportReady(db, { workspaceId: row.workspaceId, id: row.id, storageKey: key, bytes: stored.bytes, sha256: stored.sha256, rowCount: doc.rowCount, asOf: run.asOf })
    if (!ready) {
      // The row was finished by someone else (for example the stuck-export sweep): this file belongs to nothing.
      await storage.delete(key)
      log('export state moved while generating: the file was removed')
      return
    }
    log(`export ready (${row.format}, ${stored.bytes} bytes, ${doc.rowCount} rows)`)
  } catch (error) {
    const failure = classifyExportFailure(error)
    log(`export generation failed (${failure.code}, attempt ${attempt} of ${maxAttempts}): ${causeOf(error)}`)
    if (storage) {
      try {
        await storage.delete(key) // a partly written or unused file never stays
      } catch (cleanupError) {
        log(`export file cleanup failed: ${causeOf(cleanupError)}`)
      }
    }
    if (failure.retryable && attempt < maxAttempts) {
      await releaseReportExport(db, row.workspaceId, row.id)
      throw error instanceof Error ? error : new Error(describeError(error))
    }
    await markReportExportFailed(db, row.workspaceId, row.id, failure.code)
    throw new NonRetryableError(`export failed: ${failure.code}`)
  }
}
