// Report exports (task RPT03). Pure vocabulary and rules shared by the database layer, the worker that writes the files and the web download route:
// formats, the status machine, the FIXED error codes the owner sees, retention, limits, the spreadsheet formula-injection rule and the metadata
// block every format carries. The numbers themselves come from `runReport` (RPT01, `docs/reporting.md`); nothing here computes a figure.
import type { MetricId, ReportScope } from './metrics.ts'

export const EXPORT_FORMATS = ['csv', 'xlsx', 'pdf'] as const
export type ExportFormat = (typeof EXPORT_FORMATS)[number]

export const EXPORT_STATUSES = ['requested', 'generating', 'ready', 'failed', 'expired'] as const
export type ExportStatus = (typeof EXPORT_STATUSES)[number]

/**
 * The only reasons a failed export can carry (never an error text: it can quote a title or a path). The owner sees the code and the
 * words in `EXPORT_ERROR_MESSAGES`; the cause of an unexpected failure is in the worker log and the job ledger.
 */
export const EXPORT_ERROR_CODES = ['report_refused', 'too_large', 'storage_not_configured', 'storage_write_failed', 'generation_failed', 'timed_out'] as const
export type ExportErrorCode = (typeof EXPORT_ERROR_CODES)[number]

export const EXPORT_ERROR_MESSAGES: Readonly<Record<ExportErrorCode, string>> = {
  report_refused: 'The report could not be run for this period or filter. Check the dates and filters and export again.',
  too_large: 'The report is larger than an export may be. Choose a shorter period or fewer metrics.',
  storage_not_configured: 'File storage is not configured on the worker, so no file could be written.',
  storage_write_failed: 'The file could not be written to storage. Try again; if it keeps failing check the storage volume.',
  generation_failed: 'The file could not be generated. Try again; if it keeps failing see the job record.',
  timed_out: 'The export did not finish in time and was stopped. Try again.',
}

export const EXPORT_MIME: Readonly<Record<ExportFormat, string>> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
}
export const EXPORT_EXTENSION: Readonly<Record<ExportFormat, string>> = { csv: 'csv', xlsx: 'xlsx', pdf: 'pdf' }

/** How long a finished file is kept (days). The workspace setting `reports.exports` may change it within the bounds. */
export const EXPORT_DEFAULT_RETENTION_DAYS = 7
export const EXPORT_MIN_RETENTION_DAYS = 1
export const EXPORT_MAX_RETENTION_DAYS = 90
export const EXPORT_SETTINGS_KEY = 'reports.exports'

/** `value` is untrusted settings JSON: anything that is not a whole number in the bounds gives the default. */
export function retentionDaysFrom(value: unknown): number {
  const days = typeof value === 'object' && value !== null ? (value as { retentionDays?: unknown }).retentionDays : undefined
  return typeof days === 'number' && Number.isInteger(days) && days >= EXPORT_MIN_RETENTION_DAYS && days <= EXPORT_MAX_RETENTION_DAYS ? days : EXPORT_DEFAULT_RETENTION_DAYS
}

/** Bounds (memory and time): data rows over all tables of one export, and the size of the finished file. The worker has 768m. */
export const EXPORT_MAX_ROWS = 20_000
export const EXPORT_MAX_BYTES = 20 * 1024 * 1024
/** Exports that are requested or generating at once (a flood guard, not a quota). */
export const EXPORT_MAX_OPEN = 5
/** A requested or generating export untouched this long is dead (its job is gone or exhausted): the sweep marks it failed `timed_out`. */
export const EXPORT_STUCK_MS = 2 * 60 * 60 * 1000

export const EXPORT_DISCLAIMER = 'Management information, not tax accounting.'

// ---------------------------------------------------------------------------------------------------------------------------------
// Formula injection (OWASP "CSV Injection")

/** A cell that STARTS with one of these is read as a formula by a spreadsheet: = + - @, a tab, a carriage return (and a line feed, which some importers treat alike). */
const FORMULA_LEAD = /^[=+\-@\t\r\n]/

/**
 * Neutralises a TEXT cell: when it would start a formula it is prefixed with an apostrophe, which spreadsheets show as plain text.
 * Applied to every text cell of CSV and XLSX (titles, account names, categories, any owner-controlled string). NOT applied to numeric
 * cells (a negative amount is a number, written as an exact decimal string) and not to the fixed words (`Unknown`).
 */
export function neutraliseCell(text: string): string {
  return FORMULA_LEAD.test(text) ? `'${text}` : text
}

/** Characters XML 1.0 and PDF text cannot carry (C0 controls other than tab, LF, CR; and NUL): replaced by a space. */
// eslint-disable-next-line no-control-regex
export const stripControls = (text: string): string => text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')

// ---------------------------------------------------------------------------------------------------------------------------------
// Metadata (every format)

export type ExportMetadataInput = {
  exportId: string
  format: ExportFormat
  generatedAt: string
  asOf: string
  scope: ReportScope
  interval: { from: string; to: string }
  metrics: readonly { id: MetricId; version: number; title: string; time: 'interval' | 'snapshot' }[]
  workspaceName: string
}

/**
 * The metadata lines every file starts with: what was measured (metric ids and versions), the scope, the currency basis, the time zone, the
 * as-of instant, when the file was generated and the disclaimer. Pairs of label and value, in a fixed order.
 */
export function exportMetadata(input: ExportMetadataInput): [string, string][] {
  const s = input.scope
  const snapshot = input.metrics.filter((m) => m.time === 'snapshot').map((m) => m.id)
  return [
    ['Report', 'Marketplace report export'],
    ['Notice', EXPORT_DISCLAIMER],
    ['Export id', input.exportId],
    ['Format', input.format],
    ['Generated at (UTC)', input.generatedAt],
    ['As of (UTC)', input.asOf],
    ['Workspace', input.workspaceName],
    ['Time zone', s.timezone],
    ['Period (local dates, inclusive)', `${s.from} to ${s.to}`],
    ['Period as UTC instants [from, to)', `${input.interval.from} to ${input.interval.to}`],
    ['Date basis', s.dateBasis === 'paid' ? 'paid date' : 'order date'],
    ['Currency basis', s.currency ? `${s.currency} only; amounts are in that currency's own units` : 'each currency reported separately; currencies are never added together and no exchange rate is applied'],
    ['Currency filter', s.currency ?? 'none'],
    ['Account filter', s.accountIds ? `${s.accountIds.length} account(s)` : 'all accounts'],
    ['Category filter', s.category ?? 'none'],
    ['Grouping', s.groupBy],
    ['Snapshot metrics', snapshot.length > 0 ? `${snapshot.join(', ')} show the state at the as-of instant; the period does not apply to them` : 'none'],
    ['Metrics', input.metrics.map((m) => `${m.id} v${m.version}`).join('; ')],
    ['Amounts', 'Exact decimal amounts in the currency of their row. Unknown means nothing is recorded; Incomplete means the amount is only what is recorded. Neither is zero.'],
    ['Taxes', 'Excluded (pass-through).'],
  ]
}

/** `report-2026-05-01-to-2026-05-31.csv`: the download name is built from the validated scope only (digits and dashes), never from owner text. */
export function exportDownloadName(scope: Pick<ReportScope, 'from' | 'to'>, format: ExportFormat): string {
  return `report-${scope.from}-to-${scope.to}.${EXPORT_EXTENSION[format]}`
}
