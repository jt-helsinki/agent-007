// Input schemas of the saved-report server functions (task RPT04). Imported by the server-function file, and so by the browser bundle: only zod and the PURE domain package.
// No schema carries a workspace id (the workspace is `context.workspace`). Shape only: the scope and schedule RULES (real dates, time zone, range length, cadence, day) are the
// domain's `normaliseSavedScope` and `validateSchedule`, applied by the repository, which refuses with fixed codes.
import { EXPORT_FORMATS, METRIC_IDS, RELATIVE_PERIODS, REPORT_DATE_BASES, REPORT_GROUPS, SCHEDULE_CADENCES } from '@marketplace/domain'
import { z } from 'zod'

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const savedPeriodSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fixed'), from: localDate, to: localDate }),
  z.strictObject({ kind: z.literal('relative'), preset: z.enum(RELATIVE_PERIODS) }),
])

export const savedScopeSchema = z.strictObject({
  period: savedPeriodSchema,
  timezone: z.string().min(1).max(64).optional(),
  dateBasis: z.enum(REPORT_DATE_BASES).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable().optional(),
  accountIds: z.array(z.uuid()).max(100).nullable().optional(),
  category: z.string().min(1).max(200).nullable().optional(),
  groupBy: z.enum(REPORT_GROUPS).optional(),
})

export const scheduleSchema = z.strictObject({
  cadence: z.enum(SCHEDULE_CADENCES),
  time: z.string().min(1).max(5),
  weekday: z.number().int().min(1).max(7).nullable().optional(),
  dayOfMonth: z.number().int().min(1).max(31).nullable().optional(),
  timezone: z.string().min(1).max(64).optional(),
})

const name = z.string().min(1).max(200)
const metricIds = z.array(z.enum(METRIC_IDS)).max(METRIC_IDS.length)

export const createSavedReportInput = z.strictObject({
  name,
  scope: savedScopeSchema,
  /** Absent or empty: every metric. */
  metricIds: metricIds.optional(),
  format: z.enum(EXPORT_FORMATS).optional(),
  /** Absent or null: no schedule. */
  schedule: scheduleSchema.nullable().optional(),
  enabled: z.boolean().optional(),
})

export const updateSavedReportInput = z.strictObject({
  id: z.uuid(),
  /** The version the editor loaded (optimistic concurrency). */
  version: z.number().int().min(1),
  name: name.optional(),
  scope: savedScopeSchema.optional(),
  metricIds: metricIds.optional(),
  format: z.enum(EXPORT_FORMATS).optional(),
  /** Absent keeps the schedule, null removes it, an object replaces it. */
  schedule: scheduleSchema.nullable().optional(),
  enabled: z.boolean().optional(),
})

export const savedReportIdInput = z.strictObject({ id: z.uuid() })
export const listSavedReportRunsInput = z.strictObject({ id: z.uuid(), limit: z.number().int().min(1).max(50).optional() })
export const listSavedReportsInput = z.strictObject({})
