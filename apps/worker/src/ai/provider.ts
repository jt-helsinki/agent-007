// The AI provider interface (task C04). ONE seam between the generation handler and whatever answers: today only the fixture provider exists
// (owner decision on #15, 2026-11-30: fixtures only; a real adapter is a later task and decision #107 is open). A real adapter implements
// this interface and is added to the registry (`registry.ts`); the handler does not change.
//
// What a provider can NOT do, by construction: there is no tool, function-calling or action parameter. A provider receives text and images
// and returns ONE JSON-like object; it has no handle on the database, the storage or any marketplace. The handler validates the object
// against the strict suggestion schema before anything is stored, so a provider cannot write anything else.
//
// A real adapter must also: never log or store the request (prompt, title, image bytes), keep its key out of every error, send only the
// images it is given, honour `signal`, and report cost and usage truthfully (they feed the budget).
import type { AiFailureCode } from '@marketplace/domain'

export type AiImageInput = {
  /** `product_images.id` (not a storage key). */
  id: string
  mime: 'image/jpeg' | 'image/png' | 'image/webp'
  width: number
  height: number
  /** The WEB-SIZE derivative's bytes (never an original). */
  bytes: Uint8Array
}

export type AiRequest = {
  promptVersion: string
  schemaVersion: number
  system: string
  /** Contains the seller's title as delimited data. */
  user: string
  images: readonly AiImageInput[]
}

export type AiProviderResponse = {
  /** The candidate payload. Untrusted: the handler validates it against `strictSuggestionPayloadSchema`. */
  output: unknown
  /** The provider's raw answer, kept in `ai_generations.raw_response` (never sent to the browser). JSON-serialisable. */
  rawResponse: unknown
  usage: { inputTokens: number; outputTokens: number }
  /** Millionths of `costCurrency` (bigint, never a float). */
  costMicros: bigint
  costCurrency: string
}

/** A failure with a FIXED code. Its message is never stored or logged by the handler, so a provider may put detail in it safely only if it holds no secret; an adapter should not. */
export class AiProviderError extends Error {
  readonly code: AiFailureCode
  constructor(code: AiFailureCode, message: string = code) {
    super(message)
    this.name = 'AiProviderError'
    this.code = code
  }
}

export interface AiProvider {
  /** The registry key (`AI_PROVIDER`), stored in `ai_generations.provider`. */
  readonly id: string
  /** Stored in `ai_generations.model`; part of the cache scope (another model is a new call). */
  readonly model: string
  /** The currency of every cost this provider reports; it must equal AI_BUDGET_CURRENCY or the generation is refused. */
  readonly currency: string
  /** An UPPER BOUND of the cost of one call, in millionths of `currency`, known before the call: the budget check runs on it. */
  estimateMaxCostMicros(input: { imageCount: number }): bigint
  generate(request: AiRequest, options: { signal: AbortSignal }): Promise<AiProviderResponse>
}

/** What the worker knows about AI: built once from the environment (config.ts) and the registry. */
export type AiRuntime = {
  /** Undefined when AI_PROVIDER is unset or names no registered provider: AI is off, no request is served. */
  provider: AiProvider | undefined
  /** AI_MONTHLY_BUDGET_MICROS; 0 (the default) refuses every generation. */
  monthlyBudgetMicros: bigint
  /** AI_BUDGET_CURRENCY, three capital letters. */
  budgetCurrency: string
  /** Deadline of one provider call. */
  callTimeoutMs: number
}
