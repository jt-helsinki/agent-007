// Reconciliation functions without TanStack Start, so Vitest runs them against real PostgreSQL (task S04). The server functions in
// reconciliation.ts add the middleware (requireAuth + requireWorkspace), validation and error mapping. `ctx` comes from the middleware, never from
// the input. Nothing here calls a marketplace and nothing writes to one: a run is QUEUED for the worker, and a resolution is an explicit, version-checked
// choice that at most queues an ordinary listing command (M05). Stock is never touched.
import { ListingError, listDifferences, previewResolution, readRunStatuses, requestReconcileRun, resolveDifference, type Db } from '@marketplace/db'
import type { z } from 'zod'
import type { Ctx } from './ctx'
import {
  toDifferenceDto, toPreviewDto, toResolveDto, toRunStatusDto, type PreviewDto, type ReconciliationListDto, type ResolveTargetResultDto, type RunStatusDto,
} from './reconciliation-dto'
import type { listReconciliationInput, previewReconciliationInput, requestReconciliationInput, resolveReconciliationInput } from './reconciliation-schemas'

const actorOf = (ctx: Ctx) => ({ type: 'user' as const, userId: ctx.userId })
const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

export async function listReconciliationCore(db: Db, ctx: Ctx, input: z.output<typeof listReconciliationInput>): Promise<ReconciliationListDto> {
  const pageSize = input.pageSize ?? 25
  const page = input.page ?? 1
  const { rows, total } = await listDifferences(db, { workspaceId: ctx.workspace.id, ...defined({ accountId: input.accountId, listingId: input.listingId, kind: input.kind, status: input.status }), limit: pageSize, offset: (page - 1) * pageSize })
  return { items: rows.map(toDifferenceDto), total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) }
}

export async function getReconciliationStatusCore(db: Db, ctx: Ctx): Promise<{ accounts: RunStatusDto[] }> {
  return { accounts: (await readRunStatuses(db, ctx.workspace.id)).map(toRunStatusDto) }
}

export async function previewReconciliationCore(db: Db, ctx: Ctx, input: z.output<typeof previewReconciliationInput>): Promise<PreviewDto> {
  const result = await previewResolution(db, { workspaceId: ctx.workspace.id, differenceId: input.differenceId, choice: input.choice, ...defined({ productId: input.productId, ignoreReason: input.ignoreReason }) })
  if (!result.found) throw new ListingError('not_found')
  return toPreviewDto(result)
}

/** One choice for an explicit selection; every target is its own transaction and gets its own answer, in input order. */
export async function resolveReconciliationCore(db: Db, ctx: Ctx, input: z.output<typeof resolveReconciliationInput>): Promise<{ results: ResolveTargetResultDto[] }> {
  const results: ResolveTargetResultDto[] = []
  for (const target of input.targets) {
    const r = await resolveDifference(db, {
      workspaceId: ctx.workspace.id, differenceId: target.differenceId, expectedVersion: target.expectedVersion, choice: input.choice, actor: actorOf(ctx),
      ...defined({ productId: target.productId, ignoreReason: input.ignoreReason, acknowledgeDuplicateExposure: target.acknowledgeDuplicateExposure }),
    })
    results.push(toResolveDto(r))
  }
  return { results }
}

export type RequestReconciliationDto = { queued: true; alreadyRunning: boolean }

export async function requestReconciliationCore(db: Db, ctx: Ctx, input: z.output<typeof requestReconciliationInput>): Promise<RequestReconciliationDto> {
  const r = await requestReconcileRun(db, { workspaceId: ctx.workspace.id, accountId: input.accountId, actor: actorOf(ctx) })
  if (r.outcome === 'account_not_found') throw new ListingError('not_found')
  return { queued: true, alreadyRunning: r.alreadyRunning }
}
