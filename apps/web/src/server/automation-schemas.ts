// Input schemas of the automation server functions (task OPS01). Browser-safe: zod and the pure domain package only. No schema carries a workspace id.
import { CORRELATION_ID_PATTERN, JOB_VIEWS, JOB_STATUSES } from '@marketplace/domain'
import { z } from 'zod'

const uuid = z.uuid()
const page = z.number().int().min(1).max(100_000).optional()
const pageSize = z.number().int().min(1).max(50).optional()

export const REPAIR_KINDS = ['job_ledger', 'media', 'notifications'] as const
export const ALERT_VIEW_VALUES = ['attention', 'all'] as const

export const listJobsInput = z.strictObject({
  view: z.enum(JOB_VIEWS).optional(),
  status: z.enum(JOB_STATUSES).optional(),
  /** A task name of the catalogue, like `orders.poll_account`. */
  jobType: z.string().regex(/^[a-z][a-z_]{0,30}\.[a-z][a-z_]{0,40}$/).optional(),
  accountId: uuid.optional(),
  correlationId: z.string().regex(CORRELATION_ID_PATTERN).optional(),
  page,
  pageSize,
})
export const jobIdInput = z.strictObject({ jobId: uuid })
export const correlationInput = z.strictObject({ correlationId: z.string().regex(CORRELATION_ID_PATTERN) })
export const listAlertsInput = z.strictObject({ view: z.enum(ALERT_VIEW_VALUES).optional(), page, pageSize })
export const notificationIdInput = z.strictObject({ notificationId: uuid })
export const fileIdInput = z.strictObject({ fileId: uuid })
export const repairInput = z.strictObject({ kind: z.enum(REPAIR_KINDS) })
