import { sql } from 'drizzle-orm'
import { bigint, check, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { EXPORT_ERROR_CODES, EXPORT_FORMATS, EXPORT_STATUSES } from '@marketplace/domain'
import { createdAt, id, oneOf, updatedAt, version, versionCheck } from './columns.ts'
import { user } from './auth.ts'
import { workspaceId } from './workspace.ts'

/**
 * One requested report export (task RPT03): the validated scope, the format and, once generated, the PRIVATE file's storage key, size and hash.
 * The file is written by the worker (`reports.generate_export`) with the figures of `runReport` re-run for this scope; it is never served
 * directly, only by the authenticated download route that looks this row up by id AND workspace. `status`: requested -> generating -> ready ->
 * expired, or failed with one fixed `error_code` (never an error text). `expires_at` is set when the file is ready (ready_at + retention) and
 * the download route refuses a file past it whether or not the sweep has run yet; the sweep deletes the file and then marks the row expired
 * (`storage_key` is cleared only after the file is gone). `scope` holds the RESOLVED scope (time zone included), so a re-run gives the same report.
 */
export const reportExports = pgTable(
  'report_exports',
  {
    id: id(),
    workspaceId: workspaceId(),
    requestedByUserId: uuid('requested_by_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
    format: text('format').notNull(),
    scope: jsonb('scope').notNull(),
    /** The metric ids requested (jsonb array of catalogue ids), in catalogue order. */
    metricIds: jsonb('metric_ids').notNull(),
    status: text('status').notNull().default('requested'),
    errorCode: text('error_code'),
    retentionDays: integer('retention_days').notNull(),
    /** The report's as-of instant (the snapshot `runReport` took), once generated. */
    asOf: timestamp('as_of', { withTimezone: true }),
    rowCount: integer('row_count'),
    storageKey: text('storage_key'),
    bytes: bigint('bytes', { mode: 'number' }),
    sha256: text('sha256'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    index('report_exports_workspace_created_idx').on(t.workspaceId, t.createdAt),
    index('report_exports_status_expiry_idx').on(t.status, t.expiresAt),
    versionCheck('report_exports', t.version),
    oneOf('report_exports_format_valid', t.format, EXPORT_FORMATS),
    oneOf('report_exports_status_valid', t.status, EXPORT_STATUSES),
    oneOf('report_exports_error_code_valid', t.errorCode, EXPORT_ERROR_CODES),
    check('report_exports_scope_is_object', sql`jsonb_typeof(${t.scope}) = 'object'`),
    check('report_exports_metric_ids_is_array', sql`jsonb_typeof(${t.metricIds}) = 'array'`),
    check('report_exports_retention_valid', sql`${t.retentionDays} between 1 and 90`),
    check('report_exports_error_iff_failed', sql`(${t.status} = 'failed') = (${t.errorCode} is not null)`),
    check('report_exports_ready_has_file', sql`${t.status} <> 'ready' or (${t.storageKey} is not null and ${t.bytes} is not null and ${t.sha256} ~ '^[0-9a-f]{64}$' and ${t.expiresAt} is not null and ${t.readyAt} is not null)`),
    check('report_exports_file_only_when_ready', sql`${t.status} = 'ready' or ${t.status} = 'expired' or ${t.storageKey} is null`),
    check('report_exports_bytes_nonnegative', sql`${t.bytes} is null or ${t.bytes} >= 0`),
  ],
)
