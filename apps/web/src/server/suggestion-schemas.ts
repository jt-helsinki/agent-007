// Input schemas of the AI suggestion server functions (task C05). Browser-safe: only zod and the pure domain package.
import { AI_FAILURE_CODES, SUGGESTION_FIELDS, type AiFailureCode } from '@marketplace/domain'
import { z } from 'zod'

const uuid = z.uuid()
const field = z.enum(SUGGESTION_FIELDS)
const fieldList = (min: number) => z.array(field).min(min).max(SUGGESTION_FIELDS.length).transform((list) => [...new Set(list)])

export const suggestionProductInput = z.strictObject({ productId: uuid })

/** `fields` are the ticked fields (nothing else is written); `confirmStale` are the edited-since fields the owner agreed to replace. */
export const applySuggestionInput = z.strictObject({
  productId: uuid,
  generationId: uuid,
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  fields: fieldList(1),
  confirmStale: fieldList(0).optional(),
})
export type ApplySuggestionInput = z.input<typeof applySuggestionInput>

export const dismissSuggestionInput = z.strictObject({ productId: uuid, generationId: uuid })

/** The only failure codes a worker may report to the browser (anything else shows as a generic failure): `AI_FAILURE_CODES` in the domain package, the same list the worker writes. The UI has a sentence for each. */
export { AI_FAILURE_CODES, type AiFailureCode }
