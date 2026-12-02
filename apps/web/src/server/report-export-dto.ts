// Report export DTOs (task RPT03): what the browser receives. Ids, fixed codes and words, counts, ISO timestamps and the validated scope; never a storage
// key, a path, a hash or an error text. Pure mapping.
import type { ReportExportRow } from '@marketplace/db'
import { EXPORT_ERROR_MESSAGES, exportDownloadName, type ExportErrorCode, type ExportFormat, type ExportStatus, type MetricId, type ReportScope } from '@marketplace/domain'

export type ReportExportDto = {
  id: string
  format: ExportFormat
  status: ExportStatus
  /** Set exactly when `status` is `failed`. */
  errorCode: ExportErrorCode | null
  errorMessage: string | null
  scope: ReportScope
  metricIds: MetricId[]
  requestedAt: string
  readyAt: string | null
  expiresAt: string | null
  bytes: number | null
  rowCount: number | null
  /** The report's as-of instant, once generated. */
  asOf: string | null
  /** The name the browser saves the file under (ready only). */
  fileName: string | null
  /** `/api/exports/<id>` while the file can be downloaded (ready and not past its expiry), else null. The only way the file leaves the server. */
  downloadUrl: string | null
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())

export function toReportExportDto(row: ReportExportRow, now: Date = new Date()): ReportExportDto {
  const live = row.status === 'ready' && row.expiresAt !== null && row.expiresAt.getTime() > now.getTime()
  // A ready file past its expiry that the sweep has not reached yet is already expired for the owner.
  const status: ExportStatus = row.status === 'ready' && !live ? 'expired' : row.status
  return {
    id: row.id, format: row.format, status, errorCode: row.errorCode, errorMessage: row.errorCode ? EXPORT_ERROR_MESSAGES[row.errorCode] : null, scope: row.scope, metricIds: row.metricIds,
    requestedAt: row.createdAt.toISOString(), readyAt: iso(row.readyAt), expiresAt: iso(row.expiresAt), bytes: row.bytes, rowCount: row.rowCount, asOf: iso(row.asOf),
    fileName: live ? exportDownloadName(row.scope, row.format) : null, downloadUrl: live ? `/api/exports/${row.id}` : null,
  }
}
