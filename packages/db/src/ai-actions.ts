/** Audit actions of the AI suggestion flow (C05 review, C04 generation). Kept apart so the review and the generation code share them without importing each other. */
export const AI_ACTIONS = {
  apply: 'product.ai.apply',
  dismiss: 'product.ai.dismiss',
  regenerate: 'product.ai.regenerate_requested',
  withdraw: 'product.ai.regenerate_withdrawn',
  /** Written by the worker when it has picked up a request, whatever the outcome (generated, cache hit, refused, failed): the request is no longer waiting. */
  consumed: 'product.ai.regenerate_consumed',
} as const

/** Audit actions that change the product's input photos (and bump the version). */
export const IMAGE_ACTIONS = ['product.image.add', 'product.image.delete', 'product.image.reorder', 'product.image.set_primary'] as const

/** What became of a request the worker picked up (stored in the consumed event; no free text). */
export const AI_REQUEST_OUTCOMES = ['generated', 'cache_hit', 'ai_disabled', 'provider_unavailable', 'budget_exceeded', 'failed'] as const
export type AiRequestOutcome = (typeof AI_REQUEST_OUTCOMES)[number]
