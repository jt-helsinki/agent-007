// Input schema of the report server function (task RPT02). Browser-safe: zod and the pure domain package only. No schema carries a workspace id. The shape is checked here;
// the MEANING (a real calendar date, a range of at most 3660 days, an ISO currency, a known time zone) is checked by `resolveScope` of the domain package, the same function
// the SQL layer calls, so a refusal has one vocabulary (docs/reporting.md, *Scope*).
import { METRIC_IDS, REPORT_DATE_BASES, REPORT_GROUPS } from '@marketplace/domain'
import { z } from 'zod'

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const reportInput = z.strictObject({
  from: localDate,
  to: localDate,
  dateBasis: z.enum(REPORT_DATE_BASES).optional(),
  /** Restrict to one currency; absent = every currency, each reported on its own rows. */
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  accountIds: z.array(z.uuid()).max(100).optional(),
  category: z.string().trim().min(1).max(200).optional(),
  groupBy: z.enum(REPORT_GROUPS).optional(),
  /** Which metrics to run (default: all of the catalog, in ONE snapshot). */
  metrics: z.array(z.enum(METRIC_IDS)).min(1).max(METRIC_IDS.length).optional(),
})
export type ReportInput = z.output<typeof reportInput>
