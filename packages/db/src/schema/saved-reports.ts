import { sql } from 'drizzle-orm'
import { boolean, check, index, integer, jsonb, pgTable, smallint, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { EXPORT_FORMATS, SAVED_REPORT_RUN_OUTCOMES, SAVED_REPORT_RUN_TRIGGERS, SCHEDULE_CADENCES, SCOPE_PROBLEM_CODES } from '@marketplace/domain'
import { createdAt, id, notBlank, oneOf, updatedAt, version, versionCheck } from './columns.ts'
import { user } from './auth.ts'
import { reportExports } from './report-exports.ts'
import { workspaceId } from './workspace.ts'

/**
 * A saved report (task RPT04): a named, validated report scope (`scope`, the RESOLVED `SavedScope` of schema version `scope_version`: stored time zone, explicit defaults, a period
 * that is fixed dates or a relative preset resolved at RUN time), the metrics and the default export format, and an optional schedule (cadence, local time, day, IANA time zone).
 * `schedule_enabled` with a schedule means the scheduler (`reports.run_schedules`) creates one `report_exports` row at `next_run_at`; the run is linked in `saved_report_runs`, so
 * generation, expiry and the authorised download are the RPT03 ones. A schedule whose scope stops validating is DISABLED with a fixed `disabled_reason`, never skipped quietly.
 * `version` counts the owner's edits (optimistic concurrency); the scheduler moves `next_run_at` and `last_run_at` without bumping it, so a run never makes an open editor stale.
 */
export const savedReports = pgTable(
  'saved_reports',
  {
    id: id(),
    workspaceId: workspaceId(),
    createdByUserId: uuid('created_by_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    scope: jsonb('scope').notNull(),
    scopeVersion: integer('scope_version').notNull(),
    /** Metric ids (jsonb array, catalogue order). */
    metricIds: jsonb('metric_ids').notNull(),
    format: text('format').notNull().default('xlsx'),
    scheduleCadence: text('schedule_cadence'),
    /** Local wall-clock `HH:MM` in `schedule_timezone`. */
    scheduleTime: text('schedule_time'),
    /** 1 (Monday) to 7 (Sunday), weekly only. */
    scheduleWeekday: smallint('schedule_weekday'),
    /** 1 to 31, monthly only (a day the month lacks runs on its last day). */
    scheduleDayOfMonth: smallint('schedule_day_of_month'),
    scheduleTimezone: text('schedule_timezone'),
    scheduleEnabled: boolean('schedule_enabled').notNull().default(false),
    /** Why the scheduler switched the schedule off (fixed code, `SCOPE_PROBLEM_CODES`); null otherwise. */
    disabledReason: text('disabled_reason'),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('saved_reports_workspace_name_idx').on(t.workspaceId, sql`lower(${t.name})`),
    index('saved_reports_due_idx').on(t.nextRunAt).where(sql`${t.scheduleEnabled}`),
    versionCheck('saved_reports', t.version),
    notBlank('saved_reports_name_not_blank', t.name),
    check('saved_reports_name_length', sql`char_length(${t.name}) <= 80`),
    oneOf('saved_reports_format_valid', t.format, EXPORT_FORMATS),
    check('saved_reports_scope_is_object', sql`jsonb_typeof(${t.scope}) = 'object'`),
    check('saved_reports_scope_version_positive', sql`${t.scopeVersion} >= 1`),
    check('saved_reports_metric_ids_is_array', sql`jsonb_typeof(${t.metricIds}) = 'array'`),
    oneOf('saved_reports_cadence_valid', t.scheduleCadence, SCHEDULE_CADENCES),
    oneOf('saved_reports_disabled_reason_valid', t.disabledReason, SCOPE_PROBLEM_CODES),
    check('saved_reports_schedule_all_or_none', sql`(${t.scheduleCadence} is null) = (${t.scheduleTime} is null) and (${t.scheduleCadence} is null) = (${t.scheduleTimezone} is null)`),
    check('saved_reports_schedule_time_shape', sql`${t.scheduleTime} is null or ${t.scheduleTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
    check('saved_reports_weekday_iff_weekly', sql`coalesce(${t.scheduleCadence} = 'weekly', false) = (${t.scheduleWeekday} is not null) and (${t.scheduleWeekday} is null or ${t.scheduleWeekday} between 1 and 7)`),
    check('saved_reports_day_iff_monthly', sql`coalesce(${t.scheduleCadence} = 'monthly', false) = (${t.scheduleDayOfMonth} is not null) and (${t.scheduleDayOfMonth} is null or ${t.scheduleDayOfMonth} between 1 and 31)`),
    check('saved_reports_enabled_needs_schedule', sql`not ${t.scheduleEnabled} or ${t.scheduleCadence} is not null`),
    check('saved_reports_next_run_iff_enabled', sql`${t.scheduleEnabled} = (${t.nextRunAt} is not null)`),
    check('saved_reports_reason_only_when_off', sql`${t.disabledReason} is null or not ${t.scheduleEnabled}`),
  ],
)

/**
 * One run of a saved report: a link to the `report_exports` row it created (so history shows the export's own status, fixed error code, expiry and download), or a REFUSED run
 * (the scope no longer validated: no export, a fixed `error_code`). `scheduled_for` is the scheduled instant: unique per saved report, so a redelivered or crashed scheduler can
 * never create a second export for the same instant. `missed_runs` counts the earlier scheduled instants a downtime skipped (a catch-up runs ONCE, not a burst).
 */
export const savedReportRuns = pgTable(
  'saved_report_runs',
  {
    id: id(),
    workspaceId: workspaceId(),
    savedReportId: uuid('saved_report_id').notNull().references(() => savedReports.id, { onDelete: 'restrict' }),
    trigger: text('trigger').notNull(),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
    outcome: text('outcome').notNull(),
    exportId: uuid('export_id').references(() => reportExports.id, { onDelete: 'restrict' }),
    errorCode: text('error_code'),
    missedRuns: integer('missed_runs').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('saved_report_runs_instant_unique').on(t.savedReportId, t.scheduledFor),
    uniqueIndex('saved_report_runs_export_idx').on(t.exportId),
    index('saved_report_runs_report_created_idx').on(t.savedReportId, t.createdAt),
    oneOf('saved_report_runs_trigger_valid', t.trigger, SAVED_REPORT_RUN_TRIGGERS),
    oneOf('saved_report_runs_outcome_valid', t.outcome, SAVED_REPORT_RUN_OUTCOMES),
    oneOf('saved_report_runs_error_code_valid', t.errorCode, SCOPE_PROBLEM_CODES),
    check('saved_report_runs_schedule_has_instant', sql`${t.trigger} <> 'schedule' or ${t.scheduledFor} is not null`),
    check('saved_report_runs_export_iff_queued', sql`(${t.outcome} = 'queued') = (${t.exportId} is not null)`),
    check('saved_report_runs_error_iff_refused', sql`(${t.outcome} = 'refused') = (${t.errorCode} is not null)`),
    check('saved_report_runs_missed_nonnegative', sql`${t.missedRuns} >= 0`),
  ],
)
