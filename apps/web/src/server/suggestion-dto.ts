// Wire shapes of the AI suggestion server functions (docs/ui-data-contract.md). Pure: types and mappers. The raw provider response
// (`ai_generations.raw_response`) is never sent; usage and cost are reduced to display-safe numbers.
import type { FieldComparison, FieldStatus, RegenerationReason, SuggestionField } from '@marketplace/domain'
import type { SuggestionOverview } from '@marketplace/db'
import { z } from 'zod'
import { AI_FAILURE_CODES } from './suggestion-schemas'
import { toProductDto, type EditImpactDto, type Json, type ProductDto } from './product-dto'

export type SuggestionFieldDto = {
  field: SuggestionField
  status: FieldStatus
  current: Json
  /** What the model proposed; null = the model did not provide it (show as unknown). */
  suggested: Json
  /** What the product would hold after applying this field. */
  after: Json
  /** Keywords added or attribute keys added. */
  added: string[]
  /** Attribute keys whose existing value would change. */
  changed: string[]
  /** Attribute names the model could not fill in: show as unknown. */
  unknown: string[]
  /** Edited after the suggestion was generated. */
  changedSince: boolean
  note: string | null
}

export type SuggestionDto = {
  generationId: string
  provider: string
  model: string
  promptVersion: string
  createdAt: string
  usage: { inputTokens: number | null; outputTokens: number | null } | null
  /** Millionths of the currency, as a decimal string. */
  cost: { micros: string; currency: string } | null
  fields: SuggestionFieldDto[]
  defects: string[]
  verificationItems: string[]
  appliedFields: SuggestionField[]
}

export type AttemptDto = { status: 'pending' | 'failed'; reason: 'failed' | 'unreadable'; errorCode: string | null; provider: string; model: string; createdAt: string }

export type SuggestionPanelDto = {
  ai: { enabled: boolean; reason: 'enabled' | 'disabled' | 'not_configured' }
  /** The product version the field statuses were computed at: send it back as `expectedVersion`. */
  productVersion: number
  suggestion: SuggestionDto | null
  attempt: AttemptDto | null
  dismissedAt: string | null
  /** A regeneration was requested and no generation has started since. */
  requestedAt: string | null
  regenerate: { allowed: boolean; reason: RegenerationReason; lastCost: { micros: string; currency: string } | null }
}

export type ApplySuggestionResultDto =
  | { ok: true; unchanged: false; product: ProductDto; appliedFields: SuggestionField[]; skippedFields: SuggestionField[]; replacedStale: SuggestionField[]; editImpact: EditImpactDto }
  | { ok: true; unchanged: true; product: ProductDto; skippedFields: SuggestionField[] }
  | { ok: false; code: 'version_conflict'; latest: ProductDto }
  | { ok: false; code: 'stale_fields'; fields: SuggestionField[]; latest: ProductDto }

export type WithdrawRegenerationResultDto = { ok: true; withdrawn: boolean }
export type DismissSuggestionResultDto = { ok: true; alreadyDismissed: boolean }
export type RegenerationResultDto = { ok: true; reason: RegenerationReason; requestedAt: string } | { ok: false; reason: RegenerationReason }

export const usageSchema = z.object({ inputTokens: z.number().int().nonnegative().nullish(), outputTokens: z.number().int().nonnegative().nullish() })

const fieldDto = (c: FieldComparison): SuggestionFieldDto => ({
  field: c.field, status: c.status, current: c.current as Json, suggested: c.suggested as Json, after: c.after as Json, added: c.added, changed: c.changed, unknown: c.unknown,
  changedSince: c.changedSince, note: c.note,
})

const iso = (d: Date) => d.toISOString()
/** Only a code on the allowlist is passed on; free text (or any other code) from a provider never reaches the browser. */
export const safeCode = (error: string | null): string | null => ((AI_FAILURE_CODES as readonly string[]).includes(error ?? '') ? error : null)

export function toSuggestionPanelDto(o: SuggestionOverview): SuggestionPanelDto {
  const s = o.suggestion
  const usage = s ? usageSchema.safeParse(s.generation.usage) : null
  return {
    ai: o.ai,
    productVersion: o.product.version,
    suggestion: s && {
      generationId: s.generation.id, provider: s.generation.provider, model: s.generation.model, promptVersion: s.generation.promptVersion, createdAt: iso(s.generation.createdAt),
      usage: usage?.success ? { inputTokens: usage.data.inputTokens ?? null, outputTokens: usage.data.outputTokens ?? null } : null,
      cost: s.generation.costMicros !== null && s.generation.costCurrency ? { micros: s.generation.costMicros.toString(), currency: s.generation.costCurrency } : null,
      fields: s.comparisons.map(fieldDto), defects: s.content.defects ?? [], verificationItems: s.content.verificationItems ?? [], appliedFields: s.appliedFields,
    },
    attempt: o.attempt && {
      status: o.attempt.status, reason: o.attempt.reason, errorCode: safeCode(o.attempt.generation.error), provider: o.attempt.generation.provider,
      model: o.attempt.generation.model, createdAt: iso(o.attempt.generation.createdAt),
    },
    dismissedAt: o.dismissedAt ? iso(o.dismissedAt) : null,
    requestedAt: o.requestedAt ? iso(o.requestedAt) : null,
    regenerate: { ...o.regenerate, lastCost: o.lastCost && { micros: o.lastCost.micros.toString(), currency: o.lastCost.currency } },
  }
}

export { toProductDto }
