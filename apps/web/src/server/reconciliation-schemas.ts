// Input schemas of the reconciliation server functions (task S04). Imported by the server-function file, and so by the browser bundle: only zod and
// the PURE domain package, never the database or Node modules. No schema carries a workspace id (the workspace is `context.workspace`).
import { DIFFERENCE_KINDS, DIFFERENCE_STATUSES, IGNORE_REASONS, RESOLUTION_CHOICES } from '@marketplace/domain'
import { z } from 'zod'

const uuid = z.uuid()

export const listReconciliationInput = z.strictObject({
  accountId: uuid.optional(),
  listingId: uuid.optional(),
  kind: z.enum(DIFFERENCE_KINDS).optional(),
  status: z.enum(DIFFERENCE_STATUSES).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
})

export const previewReconciliationInput = z.strictObject({
  differenceId: uuid,
  choice: z.enum(RESOLUTION_CHOICES),
  /** An orphan has no product: the product the adopted or withdrawn listing belongs to. */
  productId: uuid.optional(),
  ignoreReason: z.enum(IGNORE_REASONS).optional(),
})

const resolveTarget = z.strictObject({
  differenceId: uuid,
  /** The `version` of the difference as the preview (or the list) showed it. */
  expectedVersion: z.number().int().min(1).max(2_000_000_000),
  productId: uuid.optional(),
  acknowledgeDuplicateExposure: z.boolean().optional(),
})

/** One explicit choice for a selection: `targets` are explicit ids (no "all"), at most 100, each version-checked and answered on its own. */
export const resolveReconciliationInput = z.strictObject({
  choice: z.enum(RESOLUTION_CHOICES),
  ignoreReason: z.enum(IGNORE_REASONS).optional(),
  targets: z.array(resolveTarget).min(1).max(100).refine((t) => new Set(t.map((x) => x.differenceId)).size === t.length, 'duplicate_targets'),
})

export const requestReconciliationInput = z.strictObject({ accountId: uuid })
