// AI generation persistence (task C04). The worker handler (`apps/worker/src/ai`) drives these; the review code (`ai-suggestions.ts`) reads
// the same input hash. No provider is called here and no network is touched.
//
// Lifecycle of one `ai_generations` row (the scoped input key is the partial unique index `ai_generations_one_active_per_input`):
//   insert pending (with the BASE SNAPSHOT: product version + one hash per suggested field)
//     --claim (lease, token, attempts + 1)--> provider call
//        --valid result--> succeeded  (payload validated against suggestionPayloadSchema BEFORE this write)
//        --invalid output / budget / images--> failed (code)           the key is released by a failed row
//        --transient error--> release the claim, stay pending (the queue retries; the last attempt marks it failed)
// Every result write is conditional on the claim token, so a delivery whose lease expired cannot overwrite the one that took over.
// `error` only ever holds a code from `AI_FAILURE_CODES`; `raw_response` holds the provider's answer and is never selected by the review code.
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, ne, or, sql, isNull, lt } from 'drizzle-orm'
import {
  AI_IMAGE_LIMITS, AI_PROMPT_VERSION, AI_SCHEMA_VERSION, computeInputHash, suggestionFieldHashes, failureBackoffMs, isAiFailureCode, isRetryableAiFailure,
  type AiFailureCode, type CurrentValues, type SuggestionField,
} from '@marketplace/domain'
import type { DbOrTx } from './client.ts'
import { AI_ACTIONS, type AiRequestOutcome } from './ai-actions.ts'
import { recordAudit } from './audit.ts'
import { parseImageVariants } from './image-variants.ts'
import { aiGenerations, auditLogs, productImages, products } from './schema/index.ts'

/** How long a claim excludes another delivery. Longer than the provider call's own deadline (`AI_CALL_TIMEOUT_MS` in the worker). */
export const AI_CLAIM_LEASE_MS = 5 * 60_000

export type GenerationImage = { id: string; key: string; mime: 'image/jpeg' | 'image/png' | 'image/webp'; width: number; height: number; sha256: string; bytes: number }

export type GenerationInput = {
  productId: string
  version: number
  archived: boolean
  title: string | null
  /** The fields the review compares (for the base snapshot). */
  values: CurrentValues
  /** The web-size derivatives that would be sent (photos only, ready, at most the configured count and edge), in order. */
  images: GenerationImage[]
  inputHash: string
}

const valuesOf = (row: typeof products.$inferSelect): CurrentValues => ({
  title: row.title, description: row.description, category: row.category, condition: row.condition, keywords: row.keywords, attributes: row.attributes as Record<string, unknown>,
})

/**
 * What a generation would show the model for this product, and the hash of it. Never reads an original and never a video: only the
 * `web-1600` derivative of a READY photo (upload state `uploaded`), at most `AI_IMAGE_LIMITS.maxImages`, none wider than `maxEdge`.
 * Null when the product is not in the workspace. The web (to tell whether a saved suggestion is current) and the worker both call this.
 */
export async function readGenerationInput(db: DbOrTx, workspaceId: string, productId: string): Promise<GenerationInput | null> {
  const [product] = await db.select().from(products).where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
  if (!product) return null
  const rows = await db.select({ id: productImages.id, variants: productImages.variants }).from(productImages)
    .where(and(eq(productImages.workspaceId, workspaceId), eq(productImages.productId, productId), eq(productImages.mediaKind, 'image'), eq(productImages.uploadState, 'uploaded')))
    .orderBy(asc(productImages.position), asc(productImages.createdAt), asc(productImages.id))
  const images: GenerationImage[] = []
  for (const row of rows) {
    if (images.length >= AI_IMAGE_LIMITS.maxImages) break
    const variant = parseImageVariants(row.variants).find((v) => v.variant === AI_IMAGE_LIMITS.variant)
    if (!variant || Math.max(variant.width, variant.height) > AI_IMAGE_LIMITS.maxEdge) continue
    images.push({ id: row.id, key: variant.key, mime: variant.mime, width: variant.width, height: variant.height, sha256: variant.sha256, bytes: variant.bytes })
  }
  const title = product.title?.trim() || product.originalTitle.trim() || null
  return {
    productId, version: product.version, archived: product.archivedAt !== null, title, values: valuesOf(product), images,
    inputHash: computeInputHash({ title, imageHashes: images.map((i) => i.sha256) }),
  }
}

// -------------------------------------------------------------------------------------------------------- requests (audit events)

type EventRow = { id: string; action: string; change: unknown; occurredAt: Date }
const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {})

/**
 * The regeneration request the worker should serve: the newest `product.ai.regenerate_requested` event that was neither withdrawn nor
 * consumed after it. Null when none is open (a redelivered job after the request was served finds nothing and does nothing).
 */
export function openRequestOf(events: readonly EventRow[]): { id: string; requestedAt: Date } | null {
  const sorted = [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
  const request = [...sorted].reverse().find((e) => e.action === AI_ACTIONS.regenerate)
  if (!request) return null
  const closed = sorted.some((e) =>
    e.occurredAt.getTime() > request.occurredAt.getTime() &&
    (e.action === AI_ACTIONS.withdraw || (e.action === AI_ACTIONS.consumed && objectOf(e.change).requestEventId === request.id)))
  return closed ? null : { id: request.id, requestedAt: request.occurredAt }
}

export async function findOpenRegenerationRequest(db: DbOrTx, workspaceId: string, productId: string): Promise<{ id: string; requestedAt: Date } | null> {
  const events = await db.select({ id: auditLogs.id, action: auditLogs.action, change: auditLogs.change, occurredAt: auditLogs.occurredAt }).from(auditLogs)
    .where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.targetType, 'product'), eq(auditLogs.targetId, productId),
      inArray(auditLogs.action, [AI_ACTIONS.regenerate, AI_ACTIONS.withdraw, AI_ACTIONS.consumed])))
    .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id)).limit(200)
  return openRequestOf(events)
}

/** Closes a request: one `product.ai.regenerate_consumed` event (ids and a fixed outcome; no free text). Call in the transaction that decided the outcome. */
export async function consumeRegenerationRequest(
  tx: DbOrTx,
  input: { workspaceId: string; productId: string; requestEventId: string; outcome: AiRequestOutcome; generationId?: string | null; code?: AiFailureCode | null; correlationId?: string | null },
): Promise<void> {
  await recordAudit(tx, {
    workspaceId: input.workspaceId, actor: { type: 'worker' }, source: 'ai', action: AI_ACTIONS.consumed, targetType: 'product', targetId: input.productId,
    correlationId: input.correlationId ?? null,
    change: { requestEventId: input.requestEventId, outcome: input.outcome, generationId: input.generationId ?? null, code: input.code ?? null },
  })
}

// ---------------------------------------------------------------------------------------------------------------------- the row

export type GenerationKey = { workspaceId: string; productId: string; inputHash: string; provider: string; model: string }
export type ActiveGeneration = { id: string; status: 'pending' | 'succeeded'; claimedAt: Date | null; attempts: number }

const keyWhere = (k: GenerationKey) => and(
  eq(aiGenerations.workspaceId, k.workspaceId), eq(aiGenerations.productId, k.productId), eq(aiGenerations.inputHash, k.inputHash),
  eq(aiGenerations.provider, k.provider), eq(aiGenerations.model, k.model), eq(aiGenerations.promptVersion, AI_PROMPT_VERSION), eq(aiGenerations.schemaVersion, AI_SCHEMA_VERSION),
  inArray(aiGenerations.status, ['pending', 'succeeded']),
)

/** The pending or succeeded row for this scoped input, if any (a succeeded one is the cache). */
export async function findActiveGeneration(db: DbOrTx, key: GenerationKey): Promise<ActiveGeneration | null> {
  const [row] = await db.select({ id: aiGenerations.id, status: aiGenerations.status, claimedAt: aiGenerations.claimedAt, attempts: aiGenerations.attempts }).from(aiGenerations).where(keyWhere(key))
  return row ? { ...row, status: row.status as 'pending' | 'succeeded' } : null
}

/**
 * Creates the pending row with the base snapshot (`created_at` is the database clock: the column default, never a JS date), or returns the
 * existing pending/succeeded row of the same scoped input (`created: false`). Two workers cannot both create one: the partial unique index decides.
 */
export async function startGeneration(db: DbOrTx, key: GenerationKey, input: GenerationInput): Promise<{ id: string; created: boolean }> {
  const [row] = await db.insert(aiGenerations).values({
    workspaceId: key.workspaceId, productId: key.productId, inputHash: key.inputHash, provider: key.provider, model: key.model,
    promptVersion: AI_PROMPT_VERSION, schemaVersion: AI_SCHEMA_VERSION, status: 'pending', baseVersion: input.version, baseFields: suggestionFieldHashes(input.values),
  }).onConflictDoNothing().returning({ id: aiGenerations.id })
  if (row) return { id: row.id, created: true }
  const existing = await findActiveGeneration(db, key)
  if (!existing) throw new Error('generation row vanished during start') // a failed row released the key between the insert and the read: the caller retries
  return { id: existing.id, created: false }
}

/** Takes the lease on a pending row (no live lease) and counts the attempt. Returns the claim token, or null (finished, or another delivery holds the lease). */
export async function claimGeneration(db: DbOrTx, workspaceId: string, id: string, leaseMs: number = AI_CLAIM_LEASE_MS): Promise<{ token: string; attempts: number } | null> {
  const token = randomUUID()
  const [row] = await db.update(aiGenerations)
    .set({ claimedAt: sql`clock_timestamp()`, claimToken: token, attempts: sql`${aiGenerations.attempts} + 1` })
    .where(and(
      eq(aiGenerations.id, id), eq(aiGenerations.workspaceId, workspaceId), eq(aiGenerations.status, 'pending'),
      or(isNull(aiGenerations.claimedAt), lt(aiGenerations.claimedAt, sql`clock_timestamp() - (${leaseMs} * interval '1 millisecond')`)),
    )).returning({ attempts: aiGenerations.attempts })
  return row ? { token, attempts: row.attempts } : null
}

export type GenerationResult = {
  rawResponse?: unknown
  usage?: { inputTokens: number; outputTokens: number } | null
  costMicros?: bigint | null
  costCurrency?: string | null
}

const resultColumns = (r: GenerationResult) => ({
  ...(r.rawResponse !== undefined ? { rawResponse: r.rawResponse } : {}),
  usage: r.usage ?? null,
  costMicros: r.costMicros ?? null,
  costCurrency: r.costMicros === null || r.costMicros === undefined ? null : (r.costCurrency ?? null),
})

/** The claim token must still be the row's: false means another delivery took over and nothing was written. */
const held = (workspaceId: string, id: string, token: string) =>
  and(eq(aiGenerations.id, id), eq(aiGenerations.workspaceId, workspaceId), eq(aiGenerations.status, 'pending'), eq(aiGenerations.claimToken, token))

/** pending -> succeeded with the VALIDATED payload (the caller parsed it with the strict suggestion schema before this call). */
export async function succeedGeneration(db: DbOrTx, workspaceId: string, id: string, token: string, validated: unknown, result: GenerationResult): Promise<boolean> {
  const rows = await db.update(aiGenerations)
    .set({ status: 'succeeded', validatedSuggestions: validated, error: null, claimedAt: null, claimToken: null, ...resultColumns(result) })
    .where(held(workspaceId, id, token)).returning({ id: aiGenerations.id })
  return rows.length === 1
}

/** pending -> failed with an allowlisted code; releases the scoped input key. */
export async function failGeneration(db: DbOrTx, workspaceId: string, id: string, token: string, code: AiFailureCode, result: GenerationResult = {}): Promise<boolean> {
  const rows = await db.update(aiGenerations)
    .set({ status: 'failed', error: code, claimedAt: null, claimToken: null, ...resultColumns(result) })
    .where(held(workspaceId, id, token)).returning({ id: aiGenerations.id })
  return rows.length === 1
}

/** A transient failure with attempts left (or a shutdown, code null): free the lease, remember the code, stay pending (the queue retries with backoff). */
export async function releaseGeneration(db: DbOrTx, workspaceId: string, id: string, token: string, code: AiFailureCode | null): Promise<boolean> {
  const rows = await db.update(aiGenerations).set({ claimedAt: null, claimToken: null, error: code }).where(held(workspaceId, id, token)).returning({ id: aiGenerations.id })
  return rows.length === 1
}

/** Pending rows of this product for ANOTHER input (the product changed between attempts) without a live lease become failed `superseded`. */
export async function supersedeStaleGenerations(db: DbOrTx, workspaceId: string, productId: string, keepId: string, leaseMs: number = AI_CLAIM_LEASE_MS): Promise<number> {
  const rows = await db.update(aiGenerations).set({ status: 'failed', error: 'superseded', claimedAt: null, claimToken: null })
    .where(and(
      eq(aiGenerations.workspaceId, workspaceId), eq(aiGenerations.productId, productId), eq(aiGenerations.status, 'pending'), ne(aiGenerations.id, keepId),
      or(isNull(aiGenerations.claimedAt), lt(aiGenerations.claimedAt, sql`clock_timestamp() - (${leaseMs} * interval '1 millisecond')`)),
    )).returning({ id: aiGenerations.id })
  return rows.length
}

// -------------------------------------------------------------------------------------------------------------- budget and backoff

/** Cost recorded this calendar month (UTC, database clock) in `currency`, in millionths. Failed rows that were priced count too. */
export async function monthlySpendMicros(db: DbOrTx, workspaceId: string, currency: string): Promise<bigint> {
  const result = await db.execute<{ total: string }>(sql`
    select coalesce(sum(cost_micros), 0)::text as total from ai_generations
    where workspace_id = ${workspaceId} and cost_currency = ${currency}
      and created_at >= (date_trunc('month', timezone('UTC', clock_timestamp())) at time zone 'UTC')`)
  return BigInt(result.rows[0]?.total ?? '0')
}

/**
 * Failures in a row for the product (newest first, up to the newest succeeded row), counting only provider-side ones (a superseded, budget
 * or photo failure is not the provider's fault), and the age of the newest one by the DATABASE clock. Input of `failureBackoffMs`.
 */
export async function recentFailures(db: DbOrTx, workspaceId: string, productId: string): Promise<{ failures: number; sinceLastMs: number | null; waitMs: number }> {
  const result = await db.execute<{ status: string; error: string | null; age_ms: string }>(sql`
    select status, error, (extract(epoch from (clock_timestamp() - updated_at)) * 1000)::bigint::text as age_ms from ai_generations
    where workspace_id = ${workspaceId} and product_id = ${productId} and status <> 'pending'
    order by created_at desc, id desc limit 50`)
  let failures = 0
  let sinceLastMs: number | null = null
  for (const row of result.rows) {
    if (row.status === 'succeeded') break
    const code = isAiFailureCode(row.error) ? row.error : null
    if (code === null || !(isRetryableAiFailure(code) || code === 'invalid_output')) continue
    failures += 1
    if (sinceLastMs === null) sinceLastMs = Number(row.age_ms)
  }
  const wait = failureBackoffMs(failures)
  return { failures, sinceLastMs, waitMs: sinceLastMs === null ? 0 : Math.max(0, wait - sinceLastMs) }
}

/** After applying fields of a suggestion the baseline of those fields moves to the applied value (applying is not an edit since the suggestion). */
export async function advanceBaseline(tx: DbOrTx, generationId: string, product: typeof products.$inferSelect, fields: readonly SuggestionField[]): Promise<void> {
  const now = suggestionFieldHashes(valuesOf(product))
  const patch = Object.fromEntries(fields.map((f) => [f, now[f]]))
  await tx.update(aiGenerations)
    .set({ baseFields: sql`coalesce(${aiGenerations.baseFields}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`, baseVersion: product.version })
    .where(and(eq(aiGenerations.id, generationId), sql`${aiGenerations.baseFields} is not null`))
}
