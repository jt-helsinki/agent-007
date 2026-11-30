// AI suggestion review (task C05): reads the generations C04 will write (`ai_generations`) and applies a CHOSEN subset of a validated
// suggestion to a product. Nothing here calls an AI provider or creates a generation. Same conventions as products.ts: free functions on
// `Db | Tx`, every query scoped by workspace, every write is one transaction with its audit events.
//
// State that has no column of its own is derived from the audit log (no schema change):
// - dismissed: an event `product.ai.dismiss` whose change holds the generation id;
// - applied fields: `product.ai.apply` events (the same change carries before and after);
// - a requested regeneration: `product.ai.regenerate_requested`, not withdrawn (`product.ai.regenerate_withdrawn`) and not consumed by the
//   worker (`product.ai.regenerate_consumed`, task C04: written for EVERY outcome, a cache hit included, so nothing waits forever); the
//   request also enqueues the `ai.generate_suggestions` job in its own transaction;
// - fields edited since the suggestion: for a C04 row, the BASE SNAPSHOT stored when the generation was created (`base_fields`: one hash per
//   suggested field; applying a field advances its baseline) and `input_hash` (title + web-size photos + prompt/schema versions) for
//   "inputs changed". Rows without a snapshot (written before C04, tests only) keep the audit rule below:
//   `product.update` events after the generation's `created_at` that did not come from applying
//   THIS generation (matched by correlation id). The suggestion stores no copy of the product it was based on (a base snapshot is C04's
//   job, issue #33). FAIL CLOSED: if `products.version` is not explained by the audited version chain (1 + the version steps of every
//   `product.update` + one per image event), something changed outside the audit log and EVERY field counts as edited since.
//   Time caveat: `created_at` is read as a JS Date (millisecond precision, the transaction start), audit events use clock_timestamp()
//   (microseconds). Truncation moves the boundary EARLIER, so an event in the same millisecond counts as after (never a missed edit);
//   an event at exactly the same instant does not (`gt`).
// Only the newest SUCCEEDED generation is reviewable: dismissing it does not bring an older one back, and an older one cannot be applied.
// `replaces` (overwriting a value the product holds) is confirmed in the UI only; `stale` is enforced by the server.
// The AI switch is the settings row `ai.enabled` = `{ "enabled": true|false }`; no row means not set up.
import { randomUUID } from 'node:crypto'
import { and, desc, eq, getTableColumns, gt, inArray, sql } from 'drizzle-orm'
import {
  SUGGESTION_FIELDS, SUGGESTION_LIMITS, compareSuggestion, decideRegeneration, fieldsChangedFromSnapshot, selectFields, suggestionFieldHashes,
  type CurrentValues, type EditClassification, type FieldComparison, type RegenerationDecision, type SuggestionContent, type SuggestionField,
} from '@marketplace/domain'
import { z } from 'zod'
import type { DbOrTx, Tx } from './client.ts'
import { inTransaction } from './tx.ts'
import { recordAudit } from './audit.ts'
import { AI_ACTIONS, IMAGE_ACTIONS } from './ai-actions.ts'

import { advanceBaseline, openRequestOf, readGenerationInput } from './ai-generation.ts'
import { enqueueJob } from './jobs/enqueue.ts'
import { AI_QUEUE_NAME } from './jobs/constants.ts'
import { ProductError, updateProduct, type ProductRow } from './products.ts'
import { aiGenerations, auditLogs, products, settings } from './schema/index.ts'

// `raw_response` (provider text) is never selected by the review code: it cannot reach a DTO by accident.
const { rawResponse: _omitRaw, ...GENERATION_COLUMNS } = getTableColumns(aiGenerations)
export type GenerationRow = Omit<typeof aiGenerations.$inferSelect, 'rawResponse'>

// ------------------------------------------------------------------------------------------------------------------- payload

const note = (max: number) => z.string().trim().min(1).max(max)
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const attributeValue = z.union([z.string().trim().min(1).max(500), z.boolean(), z.number().int().refine(Number.isSafeInteger), z.null()])
const dedupe = <T>(list: T[]): T[] => [...new Set(list)]
const list = (max: number, item: number) => z.array(note(item)).max(max).transform(dedupe).nullish()

/** One schema per field. A field that fails its schema is dropped (shown as unknown); the other fields are kept. */
export const SUGGESTION_FIELD_SCHEMAS = {
  title: note(SUGGESTION_LIMITS.title).nullish(),
  description: note(SUGGESTION_LIMITS.description).nullish(),
  category: note(SUGGESTION_LIMITS.category).nullish(),
  condition: note(SUGGESTION_LIMITS.condition).nullish(),
  keywords: list(SUGGESTION_LIMITS.keywords, SUGGESTION_LIMITS.keyword),
  attributes: z.record(z.string().trim().min(1).max(60), attributeValue)
    .refine((v) => Object.keys(v).length <= SUGGESTION_LIMITS.attributeKeys && Object.keys(v).every((k) => !FORBIDDEN_KEYS.has(k.trim())))
    .nullish(),
  defects: list(50, 300),
  verificationItems: list(50, 300),
} as const

export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = [1]
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Strict schema of the WHOLE payload (what C04 must produce). The reader below is more lenient on purpose. */
export const suggestionPayloadSchema = z.object({
  ...SUGGESTION_FIELD_SCHEMAS,
  uncertainty: z.partialRecord(z.enum(SUGGESTION_FIELDS), note(300)).nullish(),
}) satisfies z.ZodType<SuggestionContent, unknown>

/** What the worker validates a provider result against BEFORE the insert: the same schema with unknown top-level keys refused, so an invalid result is a failed row, never a succeeded-but-unreadable one. */
export const strictSuggestionPayloadSchema = suggestionPayloadSchema.strict()

/**
 * Reads a stored payload field by field. One bad field (blank text, over-length, a float attribute, a 61-character keyword, a
 * `__proto__` attribute name) drops only that field: it shows as unknown. Unknown keys are ignored. The WHOLE payload is unreadable
 * (null) only when it is not an object or its `schema_version` is not supported.
 */
export function parseSuggestionPayload(value: unknown, schemaVersion: number = 1): SuggestionContent | null {
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(schemaVersion) || !isPlainObject(value)) return null
  const out: Record<string, unknown> = {}
  for (const [field, schema] of Object.entries(SUGGESTION_FIELD_SCHEMAS)) {
    const parsed = schema.safeParse(value[field])
    if (parsed.success && parsed.data !== undefined) out[field] = parsed.data
  }
  if (isPlainObject(value.uncertainty)) {
    const notes: Record<string, string> = {}
    for (const f of SUGGESTION_FIELDS) {
      const parsed = note(300).safeParse(value.uncertainty[f])
      if (parsed.success) notes[f] = parsed.data
    }
    out.uncertainty = notes
  }
  return out as SuggestionContent
}

// ------------------------------------------------------------------------------------------------------------------- errors

export type SuggestionErrorCode = 'suggestion_unavailable' | 'field_not_suggested'
export class SuggestionError extends Error {
  readonly code: SuggestionErrorCode
  constructor(code: SuggestionErrorCode) {
    super(code)
    this.name = 'SuggestionError'
    this.code = code
  }
}

// ------------------------------------------------------------------------------------------------------------------ settings

export const AI_ENABLED_KEY = 'ai.enabled'
export type AiAvailability = { enabled: boolean; reason: 'enabled' | 'disabled' | 'not_configured' }

/** Whether AI suggestions are on for the workspace. No row (or an unreadable one) = not configured = off. */
export async function getAiAvailability(db: DbOrTx, workspaceId: string): Promise<AiAvailability> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, AI_ENABLED_KEY)))
  const parsed = z.object({ enabled: z.boolean() }).safeParse(row?.value)
  if (!parsed.success) return { enabled: false, reason: 'not_configured' }
  return parsed.data.enabled ? { enabled: true, reason: 'enabled' } : { enabled: false, reason: 'disabled' }
}

// -------------------------------------------------------------------------------------------------------------- audit lookups

export { AI_ACTIONS, IMAGE_ACTIONS }

type AuditRow = { id: string; action: string; change: unknown; correlationId: string | null; occurredAt: Date }
const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {})

/** Audit events of one product after `since` (all when null), oldest first. */
async function productEvents(db: DbOrTx, workspaceId: string, productId: string, actions: string[], since: Date | null): Promise<AuditRow[]> {
  return db
    .select({ id: auditLogs.id, action: auditLogs.action, change: auditLogs.change, correlationId: auditLogs.correlationId, occurredAt: auditLogs.occurredAt })
    .from(auditLogs)
    .where(and(
      eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.targetType, 'product'), eq(auditLogs.targetId, productId), inArray(auditLogs.action, actions),
      since ? gt(auditLogs.occurredAt, since) : undefined,
    ))
    .orderBy(auditLogs.occurredAt, auditLogs.id)
}

const generationIdOf = (row: AuditRow): string | undefined => {
  const id = objectOf(row.change).generationId
  return typeof id === 'string' ? id : undefined
}


/** Version steps the audit log explains: every `product.update` (versionTo - versionFrom) and one per image event. */
async function auditedVersion(db: DbOrTx, workspaceId: string, productId: string): Promise<number> {
  const events = await productEvents(db, workspaceId, productId, ['product.update', ...IMAGE_ACTIONS], null)
  let version = 1
  for (const e of events) {
    const c = objectOf(e.change)
    version += e.action === 'product.update' && typeof c.versionFrom === 'number' && typeof c.versionTo === 'number' ? c.versionTo - c.versionFrom : 1
  }
  return version
}

/**
 * The product fields edited after `generation` was created, by anyone except applying that same generation, and whether the inputs
 * (photos, title) changed. Fails closed: when the product's version is not explained by the audit log, every field counts as edited.
 */
export async function fieldsChangedSince(db: DbOrTx, workspaceId: string, productId: string, generation: Pick<GenerationRow, 'id' | 'createdAt'> & Partial<Pick<GenerationRow, 'baseFields' | 'inputHash'>>): Promise<{ suggestion: SuggestionField[]; inputs: boolean; unexplained: boolean }> {
  if (generation.baseFields !== null && generation.baseFields !== undefined && generation.inputHash !== undefined) {
    // C04 row: compare with the snapshot taken when the generation was created. Exact per field, whatever the audit log says (fail closed: an
    // unhashable or missing entry counts as edited), and the input hash decides whether photos or the title changed.
    const input = await readGenerationInput(db, workspaceId, productId)
    if (!input) return { suggestion: [...SUGGESTION_FIELDS], inputs: true, unexplained: true }
    const changed = fieldsChangedFromSnapshot(generation.baseFields, suggestionFieldHashes(input.values))
    return { suggestion: changed, inputs: input.inputHash !== generation.inputHash, unexplained: false }
  }
  const events = await productEvents(db, workspaceId, productId, ['product.update', ...IMAGE_ACTIONS, AI_ACTIONS.apply], generation.createdAt)
  const ownApply = new Set(events.filter((e) => e.action === AI_ACTIONS.apply && generationIdOf(e) === generation.id && e.correlationId).map((e) => e.correlationId))
  const fields = new Set<SuggestionField>()
  let inputs = false
  for (const e of events) {
    if (e.action === AI_ACTIONS.apply) continue
    if ((IMAGE_ACTIONS as readonly string[]).includes(e.action)) { inputs = true; continue }
    if (e.correlationId !== null && ownApply.has(e.correlationId)) continue // applying THIS generation is not an edit
    const change = objectOf(e.change)
    const touched = Object.keys(objectOf(change.fields))
    for (const f of touched) if ((SUGGESTION_FIELDS as readonly string[]).includes(f)) fields.add(f as SuggestionField)
    if (change.source !== 'ai' && touched.some((f) => f === 'title' || f === 'originalTitle')) inputs = true
  }
  const [row] = await db.select({ version: products.version }).from(products).where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
  const unexplained = row !== undefined && row.version !== (await auditedVersion(db, workspaceId, productId))
  if (unexplained) return { suggestion: [...SUGGESTION_FIELDS], inputs: true, unexplained }
  return { suggestion: SUGGESTION_FIELDS.filter((f) => fields.has(f)), inputs, unexplained }
}

// ------------------------------------------------------------------------------------------------------------------- overview

export type SuggestionOverview = {
  ai: AiAvailability
  product: ProductRow
  /** The newest succeeded generation, when it is readable and not dismissed. Older ones are superseded and never shown. */
  suggestion: { generation: GenerationRow; content: SuggestionContent; comparisons: FieldComparison[]; changedSince: SuggestionField[]; appliedFields: SuggestionField[] } | null
  /** The newest row when it is running or failed, or the newest succeeded one when its saved result is unreadable. */
  attempt: { generation: GenerationRow; status: 'pending' | 'failed'; reason: 'failed' | 'unreadable' } | null
  /** The newest succeeded suggestion was dismissed. */
  dismissedAt: Date | null
  /** A regeneration was requested, not withdrawn, and no generation row exists since. */
  requestedAt: Date | null
  regenerate: RegenerationDecision
  /** Cost of the newest generation that has one (a hint for the next run). */
  lastCost: { micros: bigint; currency: string } | null
}

export const currentValuesOf = (row: ProductRow): CurrentValues => ({
  title: row.title, description: row.description, category: row.category, condition: row.condition, keywords: row.keywords,
  attributes: row.attributes as Record<string, unknown>,
})

/** Everything the review panel needs for one product, in one consistent read. Null when the product is not in the workspace. */
export async function getSuggestionOverview(db: DbOrTx, workspaceId: string, productId: string): Promise<SuggestionOverview | null> {
  const [product] = await db.select().from(products).where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
  if (!product) return null
  const ai = await getAiAvailability(db, workspaceId)
  const rows: GenerationRow[] = await db.select(GENERATION_COLUMNS).from(aiGenerations)
    .where(and(eq(aiGenerations.workspaceId, workspaceId), eq(aiGenerations.productId, productId)))
    .orderBy(desc(aiGenerations.createdAt), desc(aiGenerations.id)).limit(20)
  const events = await productEvents(db, workspaceId, productId, Object.values(AI_ACTIONS), null)
  const dismissed = new Map(events.filter((e) => e.action === AI_ACTIONS.dismiss).map((e) => [generationIdOf(e), e.occurredAt] as const))
  const top = rows[0] ?? null
  // Only the newest succeeded row can be reviewed. Rows are newest first, so a 20-row window always contains it unless 20 newer
  // attempts failed or are pending; then there is nothing to review (the attempt notice says so) rather than a guess.
  const current = rows.find((r) => r.status === 'succeeded') ?? null
  const content = current ? parseSuggestionPayload(current.validatedSuggestions, current.schemaVersion) : null
  const currentDismissed = current ? dismissed.get(current.id) ?? null : null

  let suggestion: SuggestionOverview['suggestion'] = null
  if (current && content && !currentDismissed) {
    const since = await fieldsChangedSince(db, workspaceId, productId, current)
    const applied = new Set<SuggestionField>()
    for (const e of events) if (e.action === AI_ACTIONS.apply && generationIdOf(e) === current.id) for (const f of (objectOf(e.change).fields as string[] | undefined) ?? []) if ((SUGGESTION_FIELDS as readonly string[]).includes(f)) applied.add(f as SuggestionField)
    suggestion = {
      generation: current, content, changedSince: since.suggestion, comparisons: compareSuggestion(currentValuesOf(product), content, new Set(since.suggestion)),
      appliedFields: SUGGESTION_FIELDS.filter((f) => applied.has(f)),
    }
  }

  let attempt: SuggestionOverview['attempt'] = null
  if (top && top.status === 'pending') attempt = { generation: top, status: 'pending', reason: 'failed' }
  else if (top && top.status === 'failed') attempt = { generation: top, status: 'failed', reason: 'failed' }
  else if (current && !content && !currentDismissed) attempt = { generation: current, status: 'failed', reason: 'unreadable' }

  const inputs = current ? (await fieldsChangedSince(db, workspaceId, productId, current)).inputs : false
  // Open = not withdrawn and not consumed by the worker (any outcome), and no generation row started since (that row IS the pickup).
  const open = openRequestOf(events)
  const requested = open !== null && (top === null || open.requestedAt > top.createdAt)
  const latest: 'none' | 'pending' | 'failed' | 'succeeded' = !top ? 'none' : top.status === 'pending' ? 'pending' : top.status === 'failed' || (current && !content && !currentDismissed) ? 'failed' : 'succeeded'
  const regenerate = decideRegeneration({ aiEnabled: ai.enabled, latest, dismissed: currentDismissed !== null, inputsChanged: inputs, requested })
  const costed = rows.find((r) => r.costMicros !== null && r.costCurrency !== null)
  return {
    ai, product, suggestion, attempt, dismissedAt: currentDismissed, requestedAt: requested ? open!.requestedAt : null, regenerate,
    lastCost: costed ? { micros: costed.costMicros!, currency: costed.costCurrency! } : null,
  }
}

// ---------------------------------------------------------------------------------------------------------------------- apply

export type ApplySuggestionInput = {
  workspaceId: string
  actorUserId: string
  productId: string
  generationId: string
  /** The product `version` the owner was looking at. */
  expectedVersion: number
  /** The fields the owner ticked; nothing else is written. */
  fields: readonly SuggestionField[]
  /** Fields edited since the suggestion that the owner explicitly agreed to replace. */
  confirmStale?: readonly SuggestionField[]
  correlationId?: string
}

export type ApplySuggestionResult =
  | { kind: 'applied'; product: ProductRow; appliedFields: SuggestionField[]; skippedFields: SuggestionField[]; replacedStale: SuggestionField[]; classification: EditClassification }
  | { kind: 'unchanged'; product: ProductRow; skippedFields: SuggestionField[] }
  | { kind: 'conflict'; latest: ProductRow }
  | { kind: 'stale_fields'; fields: SuggestionField[]; latest: ProductRow }

/**
 * Applies the selected fields of the CURRENT suggestion (newest succeeded generation) to the product in ONE transaction: the product
 * update (version-checked, audited with source `ai` and the acting user: this event holds each field's before and after) and a
 * `product.ai.apply` event (generation id, fields, stale fields replaced). Refuses (nothing written) when the version moved
 * (`conflict`), or when a selected field was edited since the suggestion and not confirmed (`stale_fields`). A dismissed, superseded,
 * failed or unreadable suggestion is `suggestion_unavailable`. The generation row and the product row are locked, so concurrent
 * applies, dismissals and edits serialise.
 */
export async function applySuggestionFields(db: DbOrTx, input: ApplySuggestionInput): Promise<ApplySuggestionResult> {
  return inTransaction(db, async (tx) => {
    const [generation] = await tx.select(GENERATION_COLUMNS).from(aiGenerations)
      .where(and(eq(aiGenerations.id, input.generationId), eq(aiGenerations.workspaceId, input.workspaceId), eq(aiGenerations.productId, input.productId))).for('update')
    if (!generation) throw new ProductError('not_found')
    const [product] = await tx.select().from(products).where(and(eq(products.id, input.productId), eq(products.workspaceId, input.workspaceId))).for('update')
    if (!product) throw new ProductError('not_found')
    const content = generation.status === 'succeeded' ? parseSuggestionPayload(generation.validatedSuggestions, generation.schemaVersion) : null
    if (!content) throw new SuggestionError('suggestion_unavailable')
    const [newest] = await tx.select({ id: aiGenerations.id }).from(aiGenerations)
      .where(and(eq(aiGenerations.workspaceId, input.workspaceId), eq(aiGenerations.productId, input.productId), eq(aiGenerations.status, 'succeeded')))
      .orderBy(desc(aiGenerations.createdAt), desc(aiGenerations.id)).limit(1)
    if (newest?.id !== generation.id) throw new SuggestionError('suggestion_unavailable') // superseded by a newer suggestion
    const dismissals = (await productEvents(tx, input.workspaceId, input.productId, [AI_ACTIONS.dismiss], null)).filter((e) => generationIdOf(e) === generation.id)
    if (dismissals.length > 0) throw new SuggestionError('suggestion_unavailable')
    if (product.version !== input.expectedVersion) return { kind: 'conflict', latest: product }

    const since = await fieldsChangedSince(tx, input.workspaceId, input.productId, generation)
    const comparisons = compareSuggestion(currentValuesOf(product), content, new Set(since.suggestion))
    const selection = selectFields(comparisons, input.fields, input.confirmStale ?? [])
    if (!selection.ok) {
      if (selection.reason === 'stale_unconfirmed') return { kind: 'stale_fields', fields: selection.fields, latest: product }
      throw new SuggestionError('field_not_suggested')
    }
    if (selection.apply.length === 0) return { kind: 'unchanged', product, skippedFields: selection.skipped }

    const correlationId = input.correlationId ?? randomUUID()
    const result = await updateProduct(tx, {
      workspaceId: input.workspaceId, actorUserId: input.actorUserId, correlationId, source: 'ai', id: input.productId,
      expectedVersion: input.expectedVersion, patch: selection.patch,
    })
    if (result.kind === 'conflict') return { kind: 'conflict', latest: result.latest }
    if (result.kind === 'unchanged') return { kind: 'unchanged', product: result.product, skippedFields: selection.skipped }

    await advanceBaseline(tx, generation.id, (await tx.select().from(products).where(eq(products.id, input.productId)))[0]!, selection.apply)
    const byField = new Map(comparisons.map((c) => [c.field, c]))
    const replacedStale = selection.apply.filter((f) => byField.get(f)!.status === 'stale')
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: 'ai', action: AI_ACTIONS.apply, targetType: 'product', targetId: input.productId,
      correlationId, change: { generationId: generation.id, fields: selection.apply, replacedStale },
    })
    return { kind: 'applied', product: result.product, appliedFields: selection.apply, skippedFields: selection.skipped, replacedStale, classification: result.classification }
  })
}

// ------------------------------------------------------------------------------------------------------------------- dismiss

/** Marks a succeeded suggestion as dismissed (an audit event; the row and its raw response stay). Dismissing twice records once. */
export async function dismissSuggestion(
  db: DbOrTx,
  input: { workspaceId: string; actorUserId: string; productId: string; generationId: string; correlationId?: string },
): Promise<{ kind: 'dismissed' | 'already_dismissed' }> {
  return inTransaction(db, async (tx) => {
    const [generation] = await tx.select(GENERATION_COLUMNS).from(aiGenerations)
      .where(and(eq(aiGenerations.id, input.generationId), eq(aiGenerations.workspaceId, input.workspaceId), eq(aiGenerations.productId, input.productId))).for('update')
    if (!generation) throw new ProductError('not_found')
    if (generation.status !== 'succeeded') throw new SuggestionError('suggestion_unavailable')
    const existing = (await productEvents(tx, input.workspaceId, input.productId, [AI_ACTIONS.dismiss], null)).some((e) => generationIdOf(e) === generation.id)
    if (existing) return { kind: 'already_dismissed' }
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: 'ui', action: AI_ACTIONS.dismiss, targetType: 'product', targetId: input.productId,
      correlationId: input.correlationId, change: { generationId: generation.id, provider: generation.provider, model: generation.model },
    })
    return { kind: 'dismissed' }
  })
}

// ------------------------------------------------------------------------------------------------------------------ regenerate

export type RegenerationRequestResult =
  | { kind: 'requested'; reason: RegenerationDecision['reason']; requestedAt: Date }
  | { kind: 'refused'; reason: RegenerationDecision['reason'] }

/**
 * Records that the owner asked for a new suggestion, if the rules allow it (`decideRegeneration`). It NEVER calls an AI provider and
 * creates no `ai_generations` row: it writes one `product.ai.regenerate_requested` audit event and enqueues `ai.generate_suggestions` in the same
 * transaction; the worker consumes the request (`product.ai.regenerate_consumed`, any outcome) and creates the row. Locks the product row, so two clicks record one request.
 */
export async function requestRegeneration(
  db: DbOrTx,
  input: { workspaceId: string; actorUserId: string; productId: string; correlationId?: string },
): Promise<RegenerationRequestResult> {
  return inTransaction(db, async (tx) => {
    const [locked] = await tx.select({ id: products.id }).from(products).where(and(eq(products.id, input.productId), eq(products.workspaceId, input.workspaceId))).for('update')
    if (!locked) throw new ProductError('not_found')
    const overview = (await getSuggestionOverview(tx, input.workspaceId, input.productId))!
    if (!overview.regenerate.allowed) return { kind: 'refused', reason: overview.regenerate.reason }
    const [stamp] = (await tx.execute<{ now: Date }>(sql`select clock_timestamp() as now`)).rows
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: 'ui', action: AI_ACTIONS.regenerate, targetType: 'product', targetId: input.productId,
      correlationId: input.correlationId, change: { reason: overview.regenerate.reason, basedOnGenerationId: overview.suggestion?.generation.id ?? overview.attempt?.generation.id ?? null },
    })
    // The job is enqueued in THIS transaction (same commit as the request). One pending job per product (the key); the handler re-checks everything at pickup.
    await enqueueJob(tx as Tx, {
      workspaceId: input.workspaceId, task: 'ai.generate_suggestions', payload: { workspaceId: input.workspaceId, productId: input.productId },
      jobKey: `${input.productId}`, queueName: AI_QUEUE_NAME, entity: { type: 'product', id: input.productId }, ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    })
    return { kind: 'requested', reason: overview.regenerate.reason, requestedAt: new Date(stamp!.now) }
  })
}

/** Withdraws an open regeneration request (an audit event), so the owner is never stuck with a request nothing will run. */
export async function withdrawRegeneration(
  db: DbOrTx,
  input: { workspaceId: string; actorUserId: string; productId: string; correlationId?: string },
): Promise<{ kind: 'withdrawn' | 'nothing_to_withdraw' }> {
  return inTransaction(db, async (tx) => {
    const [locked] = await tx.select({ id: products.id }).from(products).where(and(eq(products.id, input.productId), eq(products.workspaceId, input.workspaceId))).for('update')
    if (!locked) throw new ProductError('not_found')
    const overview = (await getSuggestionOverview(tx, input.workspaceId, input.productId))!
    if (!overview.requestedAt) return { kind: 'nothing_to_withdraw' }
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: 'ui', action: AI_ACTIONS.withdraw, targetType: 'product', targetId: input.productId,
      correlationId: input.correlationId, change: { requestedAt: overview.requestedAt.toISOString() },
    })
    return { kind: 'withdrawn' }
  })
}
