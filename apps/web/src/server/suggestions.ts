import { createServerFn } from '@tanstack/react-start'
import { getDb } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as S from './suggestions.core'
import { applySuggestionInput, dismissSuggestionInput, suggestionProductInput } from './suggestion-schemas'
import { requireWorkspace } from './workspace-middleware'

// AI suggestion review (task C05). Contract: docs/ui-data-contract.md. Every function lists requireAuth AND requireWorkspace; the workspace
// is `context.workspace`, never input. None of them calls an AI provider (generation is C04).

const ctxOf = (context: { user: { id: string }; workspace: Parameters<typeof S.getSuggestionPanelCore>[1]['workspace'] }) => ({ userId: context.user.id, workspace: context.workspace })

/** The review panel's data for one product (AI on/off, newest readable suggestion with a per-field comparison, failed or running attempt, regeneration rules). */
export const getProductSuggestion = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(suggestionProductInput)
  .handler(({ data, context }) => mapErrors('getProductSuggestion', async () => S.getSuggestionPanelCore(getDb(), ctxOf(context), data.productId)))

/** Applies ONLY the selected fields, version-checked, in one transaction with its audit events. */
export const applySuggestionFields = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(applySuggestionInput)
  .handler(({ data, context }) => mapErrors('applySuggestionFields', async () => S.applySuggestionCore(getDb(), ctxOf(context), data)))

export const dismissSuggestion = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(dismissSuggestionInput)
  .handler(({ data, context }) => mapErrors('dismissSuggestion', async () => S.dismissSuggestionCore(getDb(), ctxOf(context), data)))

/** Records a regeneration request when the rules allow it, or says why not. Starts no AI call. */
export const requestSuggestionRegeneration = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(suggestionProductInput)
  .handler(({ data, context }) => mapErrors('requestSuggestionRegeneration', async () => S.requestRegenerationCore(getDb(), ctxOf(context), data.productId)))

/** Withdraws an open regeneration request (nothing else changes). */
export const withdrawSuggestionRegeneration = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(suggestionProductInput)
  .handler(({ data, context }) => mapErrors('withdrawSuggestionRegeneration', async () => S.withdrawRegenerationCore(getDb(), ctxOf(context), data.productId)))
