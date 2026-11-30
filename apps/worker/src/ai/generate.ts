// `ai.generate_suggestions` (task C04): serves ONE open regeneration request of a product. Fixtures only: the provider comes from the registry
// (`registry.ts`) and the only one is the fixture; nothing here opens a network connection or reads a key.
//
// At-least-once, so every step is idempotent:
//  1. No open request (withdrawn, or already served) -> nothing to do (a redelivered job after success ends here).
//  2. `ai.enabled` and the provider are RE-CHECKED at pickup, not trusted from the request time (consumed with a fixed outcome, no row).
//  3. Cache: a succeeded row for the same scoped input (workspace, product, input hash, provider, model, prompt and schema version) answers the
//     request with NO provider call and no new row (consumed `cache_hit`).
//  4. Backoff after failures: a request that arrives too soon after repeated failures re-schedules itself (not an attempt, nothing written).
//  5. A pending row is created with the base snapshot; the claim LEASE (token + time) makes a redelivery or a second worker wait, never double-generate.
//  6. Budget (monthly and per generation) is checked on the provider's upper-bound estimate BEFORE the call: a refusal is a failed row `budget_exceeded`.
//  7. Images: only the web-size derivatives of ready photos, at most the configured count and edge (`readGenerationInput`); an original and a
//     video are never read. Bytes are checked against the stored sha-256.
//  8. The provider result is validated against `strictSuggestionPayloadSchema` BEFORE the insert; invalid = failed row `invalid_output` with the
//     raw answer kept, never a succeeded-but-unreadable row. The success write is conditional on the claim token and in the same transaction as
//     the consumption of the request.
//     The same transactions write the C06 notification (`ai_ready` on success, `ai_failed` on a final failure; best effort).
//  9. Transient failures (`provider_timeout`, `timeout`, `rate_limited`, `provider_error`) release the claim and retry with the queue's backoff;
//     the last attempt marks the row failed. `error` only ever holds a fixed code.
// Never logged or stored outside `raw_response`: prompts, titles, captions, image bytes, provider messages.
import { Buffer } from 'node:buffer'
import { NonRetryableError, NotificationStoreError, enqueueNotification, claimGeneration, consumeRegenerationRequest, enqueueJob, failGeneration, findActiveGeneration, findOpenRegenerationRequest, getAiAvailability,
  monthlySpendMicros, readGenerationInput, recentFailures, releaseGeneration, startGeneration, strictSuggestionPayloadSchema, succeedGeneration, supersedeStaleGenerations,
  AI_CLAIM_LEASE_MS, AI_QUEUE_NAME, type AiRequestOutcome, type Db, type GenerationInput, type GenerationKey, type GenerationResult } from '@marketplace/db'
import { AI_PROMPT_VERSION, AI_SCHEMA_VERSION, NotificationError, buildPrompt, decideBudget, isAiFailureCode, isRetryableAiFailure, type AiFailureCode } from '@marketplace/domain'
import type { Storage } from '@marketplace/storage'
import type { TaskContext, TaskHandler } from '../tasks/types.ts'
import { AiProviderError, type AiImageInput, type AiProvider, type AiProviderResponse, type AiRuntime } from './provider.ts'

/** Deadline of one provider call (shorter than the claim lease, so a live call never outlives its lease). */
export const AI_CALL_TIMEOUT_MS = 90_000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_RAW_BYTES = 256 * 1024
const RESCHEDULE_SLACK_MS = 5_000

/** The provider answer as stored in `raw_response`: JSON only, bounded. */
function boundedRaw(raw: unknown): unknown {
  try {
    const text = JSON.stringify(raw)
    if (text === undefined) return null
    return text.length > MAX_RAW_BYTES ? { truncated: true, chars: text.length } : JSON.parse(text)
  } catch {
    return null
  }
}

function usageOf(response: AiProviderResponse): GenerationResult['usage'] {
  const { inputTokens, outputTokens } = response.usage ?? {}
  return Number.isSafeInteger(inputTokens) && Number.isSafeInteger(outputTokens) && inputTokens >= 0 && outputTokens >= 0 ? { inputTokens, outputTokens } : null
}

/** The cost pair only when it is a non-negative bigint and a three-letter capital currency; otherwise the call is not priced (and refused by the caller). */
function costOf(response: AiProviderResponse): { costMicros: bigint; costCurrency: string } | null {
  return typeof response.costMicros === 'bigint' && response.costMicros >= 0n && typeof response.costCurrency === 'string' && /^[A-Z]{3}$/.test(response.costCurrency)
    ? { costMicros: response.costMicros, costCurrency: response.costCurrency }
    : null
}

async function readImage(storage: Storage, image: GenerationInput['images'][number]): Promise<AiImageInput> {
  if (image.bytes > MAX_IMAGE_BYTES) throw new Error('image too large')
  const { stream } = await storage.get(image.key, { verifySha256: image.sha256 })
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.length
    if (total > MAX_IMAGE_BYTES) throw new Error('image too large')
    chunks.push(buffer)
  }
  return { id: image.id, mime: image.mime, width: image.width, height: image.height, bytes: Buffer.concat(chunks) }
}

/** A failure the queue should retry (the claim is already released): thrown AFTER the row is in its retry state. */
class RetryLater extends Error {}

export const aiGenerateSuggestions: TaskHandler<'ai.generate_suggestions'> = async ({ workspaceId, productId }, context) => {
  const { db, services, log } = context
  const request = await findOpenRegenerationRequest(db, workspaceId, productId)
  if (!request) {
    log(`ai: no open request for product ${productId}, nothing to do`)
    return
  }
  const consume = (outcome: AiRequestOutcome, extra: { generationId?: string; code?: AiFailureCode } = {}) =>
    db.transaction((tx) => consumeRegenerationRequest(tx, { workspaceId, productId, requestEventId: request.id, outcome, correlationId: context.correlationId, ...extra }))

  // 2. re-check the switch and the provider at pickup
  if (!(await getAiAvailability(db, workspaceId)).enabled) {
    await consume('ai_disabled')
    log('ai: request closed, AI is switched off')
    return
  }
  const ai = services.ai
  const provider = ai?.provider
  if (!ai || !provider) {
    await consume('provider_unavailable')
    log('ai: request closed, no AI provider is configured')
    return
  }

  const input = await readGenerationInput(db, workspaceId, productId)
  if (!input) throw new NonRetryableError('product not found')
  const key: GenerationKey = { workspaceId, productId, inputHash: input.inputHash, provider: provider.id, model: provider.model }

  // 3. cache
  const cached = await findActiveGeneration(db, key)
  if (cached?.status === 'succeeded') {
    await consume('cache_hit', { generationId: cached.id })
    log(`ai: cache hit (generation ${cached.id}), no provider call`)
    return
  }

  // 4. backoff after repeated failures (re-schedules, writes nothing)
  const backoff = await recentFailures(db, workspaceId, productId)
  if (backoff.waitMs > 0) {
    await reschedule(db, workspaceId, productId, backoff.waitMs)
    log(`ai: ${backoff.failures} failures in a row, next attempt in ${Math.ceil(backoff.waitMs / 1000)} s`)
    return
  }

  // 5. the row and its claim
  const started = await startGeneration(db, key, input)
  await supersedeStaleGenerations(db, workspaceId, productId, started.id)
  const claim = await claimGeneration(db, workspaceId, started.id)
  if (!claim) {
    const now = await findActiveGeneration(db, key)
    if (now?.status === 'succeeded') {
      await consume('cache_hit', { generationId: now.id })
      return
    }
    if (now?.status === 'pending' && now.claimedAt) {
      // Another delivery holds a live lease (or crashed holding it): wait for the lease to end instead of burning attempts.
      await reschedule(db, workspaceId, productId, Math.max(1_000, now.claimedAt.getTime() + AI_CLAIM_LEASE_MS - Date.now()) + RESCHEDULE_SLACK_MS)
      log(`ai: generation ${started.id} is leased by another attempt, will look again after the lease`)
      return
    }
    throw new Error('generation is being claimed by another attempt')
  }

  const { token: claimToken } = claim
  const done = {
    fail: async (code: AiFailureCode, outcome: AiRequestOutcome, result: GenerationResult = {}) => {
      const wrote = await db.transaction(async (tx) => {
        const ok = await failGeneration(tx, workspaceId, started.id, claimToken, code, result)
        if (ok) {
          await consumeRegenerationRequest(tx, { workspaceId, productId, requestEventId: request.id, outcome, generationId: started.id, code, correlationId: context.correlationId })
          await notify(tx, workspaceId, productId, 'ai_failed', started.id)
        }
        return ok
      })
      log(`ai: generation ${started.id} failed (${code})${wrote ? '' : ', lease lost, nothing written'}`)
    },
  }

  try {
    // 6. budget, on the upper bound of the call
    if (provider.currency !== ai.budgetCurrency) {
      await done.fail('provider_error', 'failed')
      throw new NonRetryableError('provider_error: the provider currency differs from AI_BUDGET_CURRENCY')
    }
    const estimate = provider.estimateMaxCostMicros({ imageCount: input.images.length })
    const spent = await monthlySpendMicros(db, workspaceId, ai.budgetCurrency)
    const decision = decideBudget({ budgetMicros: ai.monthlyBudgetMicros, spentMicros: spent, estimateMicros: estimate })
    if (!decision.allowed) {
      await done.fail('budget_exceeded', 'budget_exceeded')
      throw new NonRetryableError(`budget_exceeded (${decision.reason})`)
    }

    // 7. images: web-size derivatives only
    if (input.images.length === 0 || !services.storage) {
      await done.fail('images_unavailable', 'failed')
      throw new NonRetryableError('images_unavailable')
    }
    let images: AiImageInput[]
    try {
      images = []
      for (const image of input.images) images.push(await readImage(services.storage, image))
    } catch {
      await done.fail('images_unavailable', 'failed')
      throw new NonRetryableError('images_unavailable')
    }
    if (context.abortSignal.aborted) {
      await releaseGeneration(db, workspaceId, started.id, claimToken, null)
      throw new RetryLater('worker is shutting down, not calling the provider')
    }

    // the call
    const prompt = buildPrompt({ title: input.title, imageCount: images.length })
    let response: AiProviderResponse
    try {
      response = await callProvider(provider, { promptVersion: AI_PROMPT_VERSION, schemaVersion: AI_SCHEMA_VERSION, system: prompt.system, user: prompt.user, images }, ai, context)
    } catch (error) {
      const code = codeOf(error, context.abortSignal)
      if (code === null) {
        await releaseGeneration(db, workspaceId, started.id, claimToken, null).catch(() => undefined)
        throw new RetryLater('worker is shutting down, the provider call was cancelled')
      }
      if (isRetryableAiFailure(code) && context.attempt < context.maxAttempts) {
        await releaseGeneration(db, workspaceId, started.id, claimToken, code)
        log(`ai: generation ${started.id} attempt ${context.attempt} failed (${code}), will retry`)
        throw new RetryLater(`ai provider failed: ${code}`)
      }
      await done.fail(code, 'failed')
      throw new NonRetryableError(`ai provider failed: ${code}`)
    }

    // 8. price, validate, then store
    const cost = costOf(response)
    const result: GenerationResult = { rawResponse: boundedRaw(response.rawResponse), usage: usageOf(response), ...(cost ?? {}) }
    if (!cost) {
      await done.fail('provider_error', 'failed', { rawResponse: result.rawResponse })
      throw new NonRetryableError('provider_error: the response carried no valid cost')
    }
    const parsed = strictSuggestionPayloadSchema.safeParse(response.output)
    if (!parsed.success) {
      await done.fail('invalid_output', 'failed', result)
      throw new NonRetryableError('invalid_output')
    }
    const stored = await db.transaction(async (tx) => {
      const ok = await succeedGeneration(tx, workspaceId, started.id, claimToken, parsed.data, result)
      if (ok) {
        await consumeRegenerationRequest(tx, { workspaceId, productId, requestEventId: request.id, outcome: 'generated', generationId: started.id, correlationId: context.correlationId })
        await notify(tx, workspaceId, productId, 'ai_ready', started.id)
      }
      return ok
    })
    log(stored ? `ai: generation ${started.id} succeeded` : `ai: generation ${started.id} lost its lease before the result was written, nothing written`)
  } catch (error) {
    // Anything not handled above (a database error, a bug) must not leave the lease held for minutes: release it and let the queue retry.
    if (!(error instanceof NonRetryableError) && !(error instanceof RetryLater)) {
      await releaseGeneration(db, workspaceId, started.id, claimToken, 'provider_error').catch(() => undefined)
      throw new Error('ai generation attempt failed')
    }
    throw error
  }
}

/**
 * The seller's "AI ready / AI failed" message (C06 templates, ids only; the dedup key carries the generation id, so a redelivery notifies once),
 * written in the transaction that stores the outcome. Best effort like the other producers: a deterministic notification error is swallowed in a savepoint.
 */
async function notify(tx: Parameters<Parameters<Db['transaction']>[0]>[0], workspaceId: string, productId: string, kind: 'ai_ready' | 'ai_failed', generationId: string): Promise<void> {
  try {
    await tx.transaction((inner) => enqueueNotification(inner, { workspaceId, kind, params: { productId, revision: generationId }, severity: kind === 'ai_failed' ? 'warning' : 'info', correlationId: generationId }))
  } catch (error) {
    if (!(error instanceof NotificationStoreError || error instanceof NotificationError)) throw error
  }
}

/** A fixed code for a thrown error, or null when the worker itself is shutting down. Provider messages are never used. */
function codeOf(error: unknown, shutdown: AbortSignal): AiFailureCode | null {
  if (shutdown.aborted) return null
  if (error instanceof AiProviderError && isAiFailureCode(error.code)) return error.code
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout'
  return 'provider_error'
}

async function callProvider(provider: AiProvider, request: Parameters<AiProvider['generate']>[0], ai: AiRuntime, context: TaskContext): Promise<AiProviderResponse> {
  const signal = AbortSignal.any([context.abortSignal, AbortSignal.timeout(ai.callTimeoutMs)])
  return Promise.race([
    provider.generate(request, { signal }),
    new Promise<never>((_, reject) => {
      const stop = () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    }),
  ])
}

/** Runs this job again later under the same job key (the product id): the running job's key is cleared and a new one is created. */
async function reschedule(db: Db, workspaceId: string, productId: string, delayMs: number): Promise<void> {
  await db.transaction((tx) =>
    enqueueJob(tx, {
      workspaceId, task: 'ai.generate_suggestions', payload: { workspaceId, productId }, jobKey: productId, queueName: AI_QUEUE_NAME,
      entity: { type: 'product', id: productId }, runAt: new Date(Date.now() + delayMs),
    }),
  )
}
