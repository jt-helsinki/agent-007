import { createServerFn } from '@tanstack/react-start'
import { getDb, type WorkspaceInfo } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as S from './sales.core'
import {
  conflictIdInput, confirmRestockInput, listConflictsInput, listSalesInput, previewManualSaleInput, previewRestockInput, recordAdjustmentInput, recordManualSaleInput, resolveConflictInput, saleIdInput,
} from './sales-schemas'
import { requireWorkspace } from './workspace-middleware'

// Sales (task S05). Contract: docs/ui-data-contract.md (*Sales*). EVERY function lists requireAuth AND requireWorkspace (test/server-fn-guard.test.ts fails
// otherwise); the workspace is `context.workspace`, never input. None of them calls a marketplace, cancels or refunds a buyer order, or republishes a listing.

const ctxOf = (context: { user: { id: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, workspace: context.workspace })

/** One row per order line: filters, sort, pagination. Money is exact; a missing fee or refund is `unknown`, never zero. */
export const listSales = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listSalesInput)
  .handler(({ data, context }) => mapErrors('listSales', async () => S.listSalesCore(getDb(), ctxOf(context), data)))

/** Line items, finance timeline, stock movements, other-channel removal progress and the audit trail of one order line. */
export const getSaleDetail = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(saleIdInput)
  .handler(({ data, context }) => mapErrors('getSaleDetail', async () => S.getSaleDetailCore(getDb(), ctxOf(context), data.orderLineId)))

/** Order conflicts, open first. */
export const listConflicts = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listConflictsInput)
  .handler(({ data, context }) => mapErrors('listConflicts', async () => S.listConflictsCore(getDb(), ctxOf(context), data)))

/** One conflict: both orders, the inventory state, the resolution and its audit trail. */
export const getConflict = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(conflictIdInput)
  .handler(({ data, context }) => mapErrors('getConflict', async () => S.getConflictCore(getDb(), ctxOf(context), data.conflictId)))

/** What a manual sale would do (stock, status, listings withdrawn). Writes nothing. */
export const previewManualSale = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(previewManualSaleInput)
  .handler(({ data, context }) => mapErrors('previewManualSale', async () => S.previewManualSaleCore(getDb(), ctxOf(context), data)))

/** Records a manual sale (idempotent by `idempotencyKey`); other channels are delisted through the existing queued jobs. */
export const recordManualSale = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(recordManualSaleInput)
  .handler(({ data, context }) => mapErrors('recordManualSale', async () => S.recordManualSaleCore(getDb(), ctxOf(context), data)))

/** Appends a finance correction (fee, refund, shipping, adjustment) with a mandatory reason. A finance event only: no stock, no order state. */
export const recordAdjustment = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(recordAdjustmentInput)
  .handler(({ data, context }) => mapErrors('recordAdjustment', async () => S.recordAdjustmentCore(getDb(), ctxOf(context), data)))

/** What restocking would do: bounds, stock after, status after (and why it is held back). Writes nothing. */
export const previewRestock = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(previewRestockInput)
  .handler(({ data, context }) => mapErrors('previewRestock', async () => S.previewRestockCore(getDb(), ctxOf(context), data)))

/** Restocks units of a sold line (explicit approval, bounded, reason mandatory). Never republishes. */
export const confirmRestock = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(confirmRestockInput)
  .handler(({ data, context }) => mapErrors('confirmRestock', async () => S.confirmRestockCore(getDb(), ctxOf(context), data)))

/** Closes an open conflict with a kind and a note; `{ ok: false, code: 'version_conflict' | 'already_resolved', latest }` instead of a write. Never cancels or refunds a buyer order. */
export const resolveConflict = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(resolveConflictInput)
  .handler(({ data, context }) => mapErrors('resolveConflict', async () => S.resolveConflictCore(getDb(), ctxOf(context), data)))
