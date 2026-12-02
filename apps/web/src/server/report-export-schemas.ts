// Input schemas of the report export server functions (task RPT03). Imported by the server-function file, and so by the browser bundle: only zod and
// the PURE domain package. No schema carries a workspace id (the workspace is `context.workspace`). Shape only: the scope RULES (real dates, time
// zone, range length, currency) are `resolveScope`, applied by the repository, which refuses with the same codes as `runReport`.
import { EXPORT_FORMATS, METRIC_IDS, REPORT_DATE_BASES, REPORT_GROUPS } from '@marketplace/domain'
import { z } from 'zod'

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/** The scope of a report as the report screen holds it (the same fields as `ScopeInput`). */
export const exportScopeSchema = z.strictObject({
  from: localDate,
  to: localDate,
  timezone: z.string().min(1).max(64).optional(),
  dateBasis: z.enum(REPORT_DATE_BASES).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable().optional(),
  accountIds: z.array(z.uuid()).max(100).nullable().optional(),
  category: z.string().min(1).max(200).nullable().optional(),
  groupBy: z.enum(REPORT_GROUPS).optional(),
})

export const requestReportExportInput = z.strictObject({
  format: z.enum(EXPORT_FORMATS),
  scope: exportScopeSchema,
  /** Absent or empty: every metric. */
  metricIds: z.array(z.enum(METRIC_IDS)).max(METRIC_IDS.length).optional(),
})

export const getReportExportInput = z.strictObject({ id: z.uuid() })
export const listReportExportsInput = z.strictObject({ limit: z.number().int().min(1).max(50).optional() })
