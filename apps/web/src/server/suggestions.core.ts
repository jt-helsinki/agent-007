// AI suggestion review functions without TanStack Start, so Vitest runs them against real PostgreSQL (same layering as products.core.ts).
// The server functions in suggestions.ts add the middleware and error mapping. `ctx` always comes from the middleware, never from input.
// Nothing here calls an AI provider.
import { applySuggestionFields, dismissSuggestion, getSuggestionOverview, ProductError, requestRegeneration, withdrawRegeneration, type Db } from '@marketplace/db'
import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { Ctx } from './ctx'
import { toProductDto, type ApplySuggestionResultDto, type DismissSuggestionResultDto, type RegenerationResultDto, type SuggestionPanelDto, type WithdrawRegenerationResultDto, toSuggestionPanelDto } from './suggestion-dto'
import type { applySuggestionInput, dismissSuggestionInput } from './suggestion-schemas'

/** The review panel's data: AI availability, the newest readable suggestion with per-field comparison, attempts, regeneration rules. */
export async function getSuggestionPanelCore(db: Db, ctx: Ctx, productId: string): Promise<SuggestionPanelDto> {
  const overview = await getSuggestionOverview(db, ctx.workspace.id, productId)
  if (!overview) throw new ProductError('not_found')
  return toSuggestionPanelDto(overview)
}

export async function applySuggestionCore(db: Db, ctx: Ctx, input: z.output<typeof applySuggestionInput>, correlationId: string = randomUUID()): Promise<ApplySuggestionResultDto> {
  const result = await applySuggestionFields(db, {
    workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId: input.productId, generationId: input.generationId,
    expectedVersion: input.expectedVersion, fields: input.fields, confirmStale: input.confirmStale, correlationId,
  })
  switch (result.kind) {
    case 'conflict': return { ok: false, code: 'version_conflict', latest: toProductDto(result.latest) }
    case 'stale_fields': return { ok: false, code: 'stale_fields', fields: result.fields, latest: toProductDto(result.latest) }
    case 'unchanged': return { ok: true, unchanged: true, product: toProductDto(result.product), skippedFields: result.skippedFields }
    case 'applied':
      return {
        ok: true, unchanged: false, product: toProductDto(result.product), appliedFields: result.appliedFields, skippedFields: result.skippedFields,
        replacedStale: result.replacedStale, editImpact: { kind: result.classification.kind, invalidatesApproval: result.classification.invalidatesApproval },
      }
  }
}

export async function dismissSuggestionCore(db: Db, ctx: Ctx, input: z.output<typeof dismissSuggestionInput>, correlationId: string = randomUUID()): Promise<DismissSuggestionResultDto> {
  const result = await dismissSuggestion(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId: input.productId, generationId: input.generationId, correlationId })
  return { ok: true, alreadyDismissed: result.kind === 'already_dismissed' }
}

/** Records a regeneration request when the rules allow it, otherwise says why not. It does not generate anything. */
export async function requestRegenerationCore(db: Db, ctx: Ctx, productId: string, correlationId: string = randomUUID()): Promise<RegenerationResultDto> {
  const result = await requestRegeneration(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId, correlationId })
  return result.kind === 'requested' ? { ok: true, reason: result.reason, requestedAt: result.requestedAt.toISOString() } : { ok: false, reason: result.reason }
}

/** Withdraws an open regeneration request. */
export async function withdrawRegenerationCore(db: Db, ctx: Ctx, productId: string, correlationId: string = randomUUID()): Promise<WithdrawRegenerationResultDto> {
  const result = await withdrawRegeneration(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId, correlationId })
  return { ok: true, withdrawn: result.kind === 'withdrawn' }
}
