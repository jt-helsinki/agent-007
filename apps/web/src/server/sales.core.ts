// Sales functions without TanStack Start, so Vitest runs them against real PostgreSQL. The server functions in sales.ts add the middleware
// (requireAuth + requireWorkspace), validation and error mapping. `ctx` comes from the middleware, never from the input. Nothing here calls a
// marketplace: a manual sale delists other channels only through the existing queued jobs, a finance correction and a conflict resolution are database
// writes, a restock changes stock (and, by the domain rule, the status of a SOLD product) but never republishes and never cancels or refunds an order.
import {
  SalesError, confirmRestock, getConflictDetail, getSaleDetailRow, listConflictRows, listSaleRows, previewManualSale, previewRestock, recordFinanceAdjustment, recordManualSale, resolveConflict,
  type Db, type ManualSaleInput,
} from '@marketplace/db'
import type { z } from 'zod'
import type { Ctx } from './ctx'
import {
  toAdjustmentResultDto, toConfirmRestockResultDto, toConflictDetailDto, toConflictListDto, toManualSalePreviewDto, toManualSaleResultDto, toRestockPreviewDto, toSaleDetailDto, toSalesListDto,
  type AdjustmentResultDto, type ConfirmRestockResultDto, type ConflictDetailDto, type ConflictListDto, type ManualSalePreviewDto, type RecordManualSaleResultDto, type ResolveConflictResultDto,
  type RestockPreviewDto, type SaleDetailDto, type SalesListDto,
} from './sales-dto'
import type {
  confirmRestockInput, listConflictsInput, listSalesInput, previewManualSaleInput, previewRestockInput, recordAdjustmentInput, recordManualSaleInput, resolveConflictInput,
} from './sales-schemas'

const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

export async function listSalesCore(db: Db, ctx: Ctx, input: z.output<typeof listSalesInput>): Promise<SalesListDto> {
  const { from, to, ...rest } = input
  return toSalesListDto(await listSaleRows(db, ctx.workspace.id, defined({ ...rest, ...(from === undefined ? {} : { from: new Date(from) }), ...(to === undefined ? {} : { to: new Date(to) }) })))
}

export async function getSaleDetailCore(db: Db, ctx: Ctx, orderLineId: string): Promise<SaleDetailDto> {
  const detail = await getSaleDetailRow(db, ctx.workspace.id, orderLineId)
  if (!detail) throw new SalesError('not_found')
  return toSaleDetailDto(detail)
}

export async function listConflictsCore(db: Db, ctx: Ctx, input: z.output<typeof listConflictsInput>): Promise<ConflictListDto> {
  return toConflictListDto(await listConflictRows(db, ctx.workspace.id, defined(input)))
}

export async function getConflictCore(db: Db, ctx: Ctx, conflictId: string): Promise<ConflictDetailDto> {
  const detail = await getConflictDetail(db, ctx.workspace.id, conflictId)
  if (!detail) throw new SalesError('not_found')
  return toConflictDetailDto(detail)
}

const saleInputOf = (ctx: Ctx, input: z.output<typeof previewManualSaleInput>): ManualSaleInput => ({
  workspaceId: ctx.workspace.id,
  productRef: input.productId !== undefined ? { productId: input.productId } : { sku: input.sku! },
  quantity: input.quantity, unitPriceMinor: BigInt(input.unitPrice.minor), currency: input.unitPrice.currency, soldAt: new Date(input.soldAt), source: input.source, reason: input.reason,
})

/** What recording the sale would do now (stock, status, the listings that would be withdrawn). Writes nothing. */
export async function previewManualSaleCore(db: Db, ctx: Ctx, input: z.output<typeof previewManualSaleInput>): Promise<ManualSalePreviewDto> {
  return toManualSalePreviewDto(await previewManualSale(db, saleInputOf(ctx, input)))
}

/** Records the sale (idempotent by `idempotencyKey`). A shortfall is an open conflict, never negative stock. */
export async function recordManualSaleCore(db: Db, ctx: Ctx, input: z.output<typeof recordManualSaleInput>): Promise<RecordManualSaleResultDto> {
  return toManualSaleResultDto(await recordManualSale(db, { ...saleInputOf(ctx, input), userId: ctx.userId, clientKey: input.idempotencyKey }))
}

export async function recordAdjustmentCore(db: Db, ctx: Ctx, input: z.output<typeof recordAdjustmentInput>): Promise<AdjustmentResultDto> {
  return toAdjustmentResultDto(await recordFinanceAdjustment(db, {
    workspaceId: ctx.workspace.id, userId: ctx.userId, orderLineId: input.orderLineId, kind: input.kind, amountMinor: BigInt(input.amount.minor), currency: input.amount.currency,
    effectiveAt: input.effectiveAt === undefined ? new Date() : new Date(input.effectiveAt), reason: input.reason, clientKey: input.idempotencyKey,
  }))
}

export async function previewRestockCore(db: Db, ctx: Ctx, input: z.output<typeof previewRestockInput>): Promise<RestockPreviewDto> {
  return toRestockPreviewDto(await previewRestock(db, { workspaceId: ctx.workspace.id, orderLineId: input.orderLineId, quantity: input.quantity }))
}

export async function confirmRestockCore(db: Db, ctx: Ctx, input: z.output<typeof confirmRestockInput>): Promise<ConfirmRestockResultDto> {
  return toConfirmRestockResultDto(await confirmRestock(db, {
    workspaceId: ctx.workspace.id, userId: ctx.userId, orderLineId: input.orderLineId, reason: input.reason, quantity: input.quantity, restockApproved: input.restockApproved, note: input.note, clientKey: input.idempotencyKey,
  }))
}

export async function resolveConflictCore(db: Db, ctx: Ctx, input: z.output<typeof resolveConflictInput>): Promise<ResolveConflictResultDto> {
  const result = await resolveConflict(db, { workspaceId: ctx.workspace.id, userId: ctx.userId, conflictId: input.conflictId, expectedVersion: input.expectedVersion, kind: input.kind, note: input.note })
  const detail = toConflictDetailDto((await getConflictDetail(db, ctx.workspace.id, input.conflictId))!)
  if (result.status === 'resolved') return { ok: true, replayed: result.replayed, closedAs: result.closedAs, detail }
  return { ok: false, code: result.status, latest: detail }
}
