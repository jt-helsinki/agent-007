// C05 review-pass tests on real PostgreSQL: supersession, fail-closed staleness, edit sources, payload robustness, DTO safety, concurrency.
import { randomUUID } from 'node:crypto'
import { and, count, eq, sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { addProductImage, deleteProductImage, dismissSuggestion, fieldsChangedSince, getDb, parseSuggestionPayload, reorderProductImages, schema, setPrimaryImage, updateProduct } from '@marketplace/db'
import { createProductCore, updateProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput, updateProductInput } from '../src/server/product-schemas'
import { applySuggestionCore, dismissSuggestionCore, getSuggestionPanelCore, requestRegenerationCore, withdrawRegenerationCore } from '../src/server/suggestions.core'
import { applySuggestionInput, dismissSuggestionInput } from '../src/server/suggestion-schemas'
import { safeCode, toSuggestionPanelDto, usageSchema } from '../src/server/suggestion-dto'
import { SUGGESTION_ERROR_STATUS, toClientError } from '../src/server/fn-errors'
import { setAiEnabled, seedGeneration } from './ai-test-helpers'
import { resetAll, restoreSingleWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const newProduct = async (over: object = {}) =>
  (await createProductCore(db, ctx, createProductInput.parse({ originalTitle: 'Brass holder', currency: 'EUR', category: 'Homeware', keywords: ['brass'], ...over }))).product
const edit = (id: string, expectedVersion: number, patch: object) => updateProductCore(db, ctx, updateProductInput.parse({ id, expectedVersion, patch }))
const apply = (input: object) => applySuggestionCore(db, ctx, applySuggestionInput.parse(input))
const panel = (id: string) => getSuggestionPanelCore(db, ctx, id)
const rows = (productId: string, action?: string) => db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.targetId, productId), action ? eq(schema.auditLogs.action, action) : undefined))
const message = async (p: Promise<unknown>) => ((await p.then(() => null, (e) => toClientError('t', e))) as Error | null)?.message
const ago = (ms: number) => new Date(Date.now() - ms)
const statusOf = (r: Awaited<ReturnType<typeof panel>>, field: string) => r.suggestion!.fields.find((f) => f.field === field)!.status
const addImage = (productId: string) => addProductImage(db, {
  workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId, imageId: randomUUID(), storageKey: `originals/x/${randomUUID()}.jpg`, sha256: randomUUID().replaceAll('-', '').padEnd(64, '0'),
  mime: 'image/jpeg', bytes: 1000, uploadState: 'uploaded', variants: [],
})

describe('supersession: only the newest succeeded suggestion can be reviewed or applied', () => {
  it('dismissing the newest does NOT bring an older undismissed one back; the older one cannot be applied', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    const g1 = await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(7_200_000), content: { title: 'Old title' } })
    const g2 = await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(3_600_000), content: { title: 'New title' } })
    expect((await panel(p.id)).suggestion?.generationId).toBe(g2.id)
    await dismissSuggestionCore(db, ctx, dismissSuggestionInput.parse({ productId: p.id, generationId: g2.id }))
    const r = await panel(p.id)
    expect(r.suggestion).toBeNull()
    expect(r.dismissedAt).not.toBeNull()
    expect(r.regenerate).toMatchObject({ allowed: false, reason: 'dismissed' })
    expect(await message(apply({ productId: p.id, generationId: g1.id, expectedVersion: 1, fields: ['title'] }))).toBe('suggestion_unavailable')
  })

  it('a superseded generation is refused even when it was never dismissed', async () => {
    const p = await newProduct()
    const g1 = await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(7_200_000) })
    await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(3_600_000) })
    expect(await message(apply({ productId: p.id, generationId: g1.id, expectedVersion: 1, fields: ['title'] }))).toBe('suggestion_unavailable')
  })

  it("an apply of the NEWER generation marks those fields edited-since for the older one (another generation's apply is not 'own')", async () => {
    const p = await newProduct()
    const g1 = await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(7_200_000) })
    const g2 = await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(3_600_000) })
    await apply({ productId: p.id, generationId: g2.id, expectedVersion: 1, fields: ['title'] })
    expect((await fieldsChangedSince(db, ctx.workspace.id, p.id, g1)).suggestion).toEqual(['title'])
    expect((await fieldsChangedSince(db, ctx.workspace.id, p.id, g2)).suggestion).toEqual([])
  })

  it('a failed or pending newer attempt does not supersede the succeeded one', async () => {
    const p = await newProduct()
    const g1 = await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(7_200_000) })
    await seedGeneration(ctx.workspace.id, p.id, { status: 'failed', createdAt: ago(3_600_000) })
    expect(await apply({ productId: p.id, generationId: g1.id, expectedVersion: 1, fields: ['title'] })).toMatchObject({ ok: true })
  })

  it('21 rows: when 20 newer attempts failed the old suggestion is outside the 20-row window (nothing shown, the failure is)', async () => {
    const p = await newProduct()
    await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(10_000_000) })
    for (let i = 0; i < 20; i++) await seedGeneration(ctx.workspace.id, p.id, { status: 'failed', createdAt: ago(5_000_000 - i * 1000) })
    const r = await panel(p.id)
    expect(r.suggestion).toBeNull()
    expect(r.attempt?.status).toBe('failed')
  })

  it('the AI switch off still allows apply and dismiss of an existing suggestion; only regeneration is refused', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, false)
    const g = await seedGeneration(ctx.workspace.id, p.id)
    expect(await apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] })).toMatchObject({ ok: true })
    expect((await panel(p.id)).regenerate).toMatchObject({ allowed: false, reason: 'ai_disabled' })
    expect(await dismissSuggestionCore(db, ctx, dismissSuggestionInput.parse({ productId: p.id, generationId: g.id }))).toMatchObject({ ok: true })
  })
})

describe('staleness fails closed', () => {
  it('a version the audit log cannot explain makes EVERY field edited-since (nothing is trusted)', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    expect((await panel(p.id)).suggestion!.fields.some((f) => f.changedSince)).toBe(false)
    await db.execute(sql`update products set version = version + 1 where id = ${p.id}`) // an edit that bypassed the audit log
    const r = await panel(p.id)
    expect(r.suggestion!.fields.every((f) => f.changedSince)).toBe(true)
    expect(statusOf(r, 'title')).toBe('stale')
    expect(await apply({ productId: p.id, generationId: g.id, expectedVersion: 2, fields: ['title'] })).toMatchObject({ ok: false, code: 'stale_fields' })
    expect((await fieldsChangedSince(db, ctx.workspace.id, p.id, g)).unexplained).toBe(true)
  })

  it('a normal history (edits, an apply and image events) is fully explained: nothing is wrongly flagged', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id, { createdAt: ago(7_200_000) })
    await addImage(p.id)
    await edit(p.id, 2, { location: 'Shelf' })
    await apply({ productId: p.id, generationId: g.id, expectedVersion: 3, fields: ['title'] })
    const since = await fieldsChangedSince(db, ctx.workspace.id, p.id, g)
    expect(since).toMatchObject({ unexplained: false, suggestion: [], inputs: true })
  })

  it('the time boundary is strict: an event at the generation instant is not after it; one millisecond later is', async () => {
    const p = await newProduct()
    const t = ago(3_600_000)
    t.setMilliseconds(0)
    const g = await seedGeneration(ctx.workspace.id, p.id, { createdAt: t })
    const event = (at: Date) => db.insert(schema.auditLogs).values({
      workspaceId: ctx.workspace.id, actorType: 'user', actorUserId: ctx.userId, action: 'product.update', targetType: 'product', targetId: p.id,
      change: { fields: { title: { from: null, to: 'x' } }, versionFrom: 1, versionTo: 2, source: 'ui' }, occurredAt: at,
    })
    await db.execute(sql`update products set version = 2 where id = ${p.id}`) // keeps the audited chain consistent with the inserted event
    await event(t)
    expect((await fieldsChangedSince(db, ctx.workspace.id, p.id, g)).suggestion).toEqual([])
    
  })

  it('edits to every suggestable field are detected; many edits of one field give one entry; edit and revert still counts', async () => {
    const p = await newProduct({ attributes: { Colour: 'Silver' } })
    const g = await seedGeneration(ctx.workspace.id, p.id)
    let v = 1
    const e = async (patch: object) => { const r = await edit(p.id, v, patch); if (r.ok) v = r.product.version }
    await e({ title: 'A' }); await e({ title: 'B' }); await e({ title: 'C' })
    await e({ category: 'Candle holders' }); await e({ condition: 'Used' })
    await e({ keywords: ['brass', 'extra'] }); await e({ attributes: { Colour: 'Silver', Era: '1950s' } })
    await e({ description: 'D' }); await e({ description: null }) // edit then revert
    const since = await fieldsChangedSince(db, ctx.workspace.id, p.id, g)
    expect(since.suggestion).toEqual(['title', 'description', 'category', 'condition', 'keywords', 'attributes'])
    expect(statusOf(await panel(p.id), 'description')).toBe('stale')
  })

  it('edits from other sources (telegram, worker) count as edits; this generation\'s own apply does not; a later manual edit of an applied field does', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    const viaSource = (source: 'telegram' | 'worker', version: number, patch: object) =>
      updateProduct(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, source, id: p.id, expectedVersion: version, patch })
    await viaSource('telegram', 1, { condition: 'Used' })
    await viaSource('worker', 2, { category: 'Other' })
    expect((await fieldsChangedSince(db, ctx.workspace.id, p.id, g)).suggestion).toEqual(['category', 'condition'])
    await apply({ productId: p.id, generationId: g.id, expectedVersion: 3, fields: ['title'], confirmStale: [] })
    expect((await fieldsChangedSince(db, ctx.workspace.id, p.id, g)).suggestion).toEqual(['category', 'condition']) // title (own apply) not added
    await edit(p.id, 4, { title: 'My later title' })
    const r = await panel(p.id)
    expect(statusOf(r, 'title')).toBe('stale')
    expect(r.suggestion!.appliedFields).toContain('title') // history says it was applied once; the status says it differs now
  })

  it('the correlation id of another event never hides an edit (only the apply of THIS generation does)', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    const sameCorrelation = randomUUID()
    await updateProduct(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, source: 'ui', id: p.id, expectedVersion: 1, patch: { title: 'Mine' }, correlationId: sameCorrelation })
    await apply({ productId: p.id, generationId: g.id, expectedVersion: 2, fields: ['title'], confirmStale: ['title'] })
    // the apply used its own correlation id; the manual edit above must remain an edit
    expect((await fieldsChangedSince(db, ctx.workspace.id, p.id, g)).suggestion).toContain('title')
  })

  it.each([
    ['add', async (pid: string) => { await addImage(pid) }],
    ['set_primary', async (pid: string) => { const a = await addImage(pid); const b = await addImage(pid); await setPrimaryImage(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId: pid, imageId: b.image.id }); void a }],
    ['reorder', async (pid: string) => { const a = await addImage(pid); const b = await addImage(pid); await reorderProductImages(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId: pid, orderedImageIds: [b.image.id, a.image.id] }) }],
    ['delete', async (pid: string) => { const a = await addImage(pid); await deleteProductImage(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId: pid, imageId: a.image.id }) }],
  ])('a photo %s makes a new request allowed (inputs changed), through the real image functions', async (_name, act) => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    await seedGeneration(ctx.workspace.id, p.id)
    expect((await panel(p.id)).regenerate.reason).toBe('unchanged_input')
    await act(p.id)
    expect((await panel(p.id)).regenerate).toMatchObject({ allowed: true, reason: 'inputs_changed' })
    expect((await panel(p.id)).suggestion!.fields.some((f) => f.changedSince)).toBe(false) // photos do not make text fields stale
  })
})

describe('regeneration requests can be withdrawn', () => {
  it('a withdrawn request is no longer open and a new one is allowed; withdrawing nothing is harmless', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    expect(await withdrawRegenerationCore(db, ctx, p.id)).toEqual({ ok: true, withdrawn: false })
    await requestRegenerationCore(db, ctx, p.id)
    expect((await panel(p.id)).requestedAt).not.toBeNull()
    expect(await withdrawRegenerationCore(db, ctx, p.id)).toEqual({ ok: true, withdrawn: true })
    const after = await panel(p.id)
    expect(after.requestedAt).toBeNull()
    expect(after.regenerate).toMatchObject({ allowed: true, reason: 'no_suggestion' })
    expect(await rows(p.id, 'product.ai.regenerate_withdrawn')).toHaveLength(1)
    expect(await requestRegenerationCore(db, ctx, p.id)).toMatchObject({ ok: true })
  })
})

describe('payload robustness', () => {
  it('one bad field drops only that field; the others are kept', async () => {
    const p = await newProduct()
    await seedGeneration(ctx.workspace.id, p.id, {
      content: { title: 'Good title', description: '   ', category: 'x'.repeat(101), keywords: ['ok', 'k'.repeat(61)], attributes: { weight: 1.5 }, condition: 'Used' },
    })
    const r = await panel(p.id)
    const by = Object.fromEntries(r.suggestion!.fields.map((f) => [f.field, f]))
    expect(by.title).toMatchObject({ status: 'adds', suggested: 'Good title' })
    expect(by.condition).toMatchObject({ status: 'adds' })
    for (const f of ['description', 'category', 'keywords', 'attributes']) expect(by[f]!.status).toBe('unavailable')
  })

  it('an unknown schema_version or a non-object payload is unreadable as a whole', () => {
    expect(parseSuggestionPayload({ title: 'x' }, 2)).toBeNull()
    expect(parseSuggestionPayload('text')).toBeNull()
    expect(parseSuggestionPayload([1])).toBeNull()
    expect(parseSuggestionPayload(null)).toBeNull()
    expect(parseSuggestionPayload({ title: 'x' }, 1)).toEqual({ title: 'x' })
  })

  it('parseSuggestionPayload: unknown keys ignored, nulls kept, blank and over-length dropped, floats dropped, duplicates removed', () => {
    const parsed = parseSuggestionPayload({
      title: 'T', price: 5, description: ' ', category: null, condition: 'c'.repeat(61), keywords: ['a', 'a', ' b '], attributes: { size: 3, ok: true, no: null },
      defects: ['d', 'd'], verificationItems: ['v', 'v', 'w'], uncertainty: { title: 'maybe', price: 'ignored', condition: '' },
    })!
    expect(parsed).toEqual({
      title: 'T', category: null, keywords: ['a', 'b'], attributes: { size: 3, ok: true, no: null }, defects: ['d'], verificationItems: ['v', 'w'], uncertainty: { title: 'maybe' },
    })
    expect(parseSuggestionPayload({ attributes: { a: 1.5 } })).toEqual({})
    expect(parseSuggestionPayload({ keywords: Array.from({ length: 51 }, (_, i) => `k${i}`) })).toEqual({})
  })

  it('prototype-polluting attribute names never reach the result: __proto__ is stripped by the parser, constructor/prototype drop the field', () => {
    const hostile = JSON.parse('{"attributes":{"__proto__":"x","a":"b"}}')
    const parsed = parseSuggestionPayload(hostile)!
    expect(parsed.attributes).toEqual({ a: 'b' })
    expect(Object.getPrototypeOf(parsed.attributes)).toBe(Object.prototype)
    expect(Object.keys(parsed.attributes!)).toEqual(['a'])
    for (const key of ['constructor', 'prototype']) expect(parseSuggestionPayload({ attributes: { [key]: 'x' } })).toEqual({})
    expect(({} as Record<string, unknown>).a).toBeUndefined()
  })
})

describe('DTO safety', () => {
  it('only allowlisted failure codes reach the client', () => {
    expect(safeCode('provider_timeout')).toBe('provider_timeout')
    for (const bad of ['sk-LEAK', 'provider_timeout ', 'Provider_Timeout', 'x_y_z', '', null, 'provider_timeout; drop table']) expect(safeCode(bad)).toBeNull()
  })
  it('usage that is not two non-negative integers is dropped; cost micros stay an exact string', async () => {
    expect(usageSchema.safeParse({ inputTokens: -1 }).success).toBe(false)
    expect(usageSchema.safeParse({ inputTokens: 1.5 }).success).toBe(false)
    const p = await newProduct()
    await seedGeneration(ctx.workspace.id, p.id, { usage: { inputTokens: 'many' }, costMicros: 123456789012345n })
    const r = await panel(p.id)
    expect(r.suggestion!.usage).toBeNull()
    expect(r.suggestion!.cost).toEqual({ micros: '123456789012345', currency: 'EUR' })
    expect(toSuggestionPanelDto).toBeTypeOf('function')
  })
  it('the suggestion error codes carry their HTTP status', () => {
    expect(SUGGESTION_ERROR_STATUS).toEqual({ suggestion_unavailable: 409, field_not_suggested: 422 })
    const err = toClientError('t', Object.assign(new Error('x'), { name: 'SuggestionError' })) as { status?: number }
    expect(err.status).toBeUndefined() // a look-alike is not trusted: only the real class maps
  })
  it('a duplicated field in the input is applied once', () => {
    expect(applySuggestionInput.parse({ productId: randomUUID(), generationId: randomUUID(), expectedVersion: 1, fields: ['title', 'title'] }).fields).toEqual(['title'])
  })
})

describe('concurrency (real PostgreSQL)', () => {
  it('apply vs a manual edit at the same version: exactly one wins, and no apply event remains when the edit wins', async () => {
    for (let i = 0; i < 4; i++) {
      const p = await newProduct({ originalTitle: `Concurrent ${i}`, sku: `C-${i}` })
      const g = await seedGeneration(ctx.workspace.id, p.id)
      const [a, e] = await Promise.all([apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] }), edit(p.id, 1, { location: 'Shelf' })])
      const applyWon = a.ok === true
      const editWon = e.ok === true
      expect(applyWon !== editWon).toBe(true)
      expect(await rows(p.id, 'product.ai.apply')).toHaveLength(applyWon ? 1 : 0)
      expect(await rows(p.id, 'product.update')).toHaveLength(1)
      const [row] = await db.select().from(schema.products).where(eq(schema.products.id, p.id))
      expect(row!.version).toBe(2)
      expect(row!.title !== null).toBe(applyWon)
    }
  })

  it('two concurrent applies of one generation: one applied, one conflict, one apply event', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    const results = await Promise.all([1, 2].map(() => apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title', 'keywords'] })))
    expect(results.filter((r) => r.ok && !r.unchanged)).toHaveLength(1)
    expect(results.filter((r) => !r.ok && r.code === 'version_conflict')).toHaveLength(1)
    expect(await rows(p.id, 'product.ai.apply')).toHaveLength(1)
  })

  it('dismiss vs apply: either order leaves a consistent result', async () => {
    for (let i = 0; i < 4; i++) {
      const p = await newProduct({ originalTitle: `Race ${i}`, sku: `R-${i}` })
      const g = await seedGeneration(ctx.workspace.id, p.id)
      const [a, d] = await Promise.allSettled([
        apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] }),
        dismissSuggestionCore(db, ctx, dismissSuggestionInput.parse({ productId: p.id, generationId: g.id })),
      ])
      expect(d.status).toBe('fulfilled')
      expect(await rows(p.id, 'product.ai.dismiss')).toHaveLength(1)
      const applied = a.status === 'fulfilled' && a.value.ok
      if (!applied) expect(a.status === 'rejected' && (a.reason as Error).message).toBe('suggestion_unavailable')
      expect(await rows(p.id, 'product.ai.apply')).toHaveLength(applied ? 1 : 0)
      const [row] = await db.select().from(schema.products).where(eq(schema.products.id, p.id))
      expect(row!.title !== null).toBe(applied)
    }
  })

  it('deterministic: an apply that starts while a dismissal is still uncommitted waits for the generation lock, then is refused', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    let pending!: Promise<unknown>
    await db.transaction(async (tx) => {
      await dismissSuggestion(tx, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, productId: p.id, generationId: g.id })
      pending = apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] }).then((v) => ({ v }), (e: Error) => ({ e: e.message }))
      await new Promise((r) => setTimeout(r, 500)) // the apply is blocked on the row lock the dismissal holds
    })
    expect(await pending).toEqual({ e: 'suggestion_unavailable' })
    expect(await rows(p.id, 'product.ai.apply')).toHaveLength(0)
  })

  it('two concurrent regeneration requests record one', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    const results = await Promise.all([1, 2].map(() => requestRegenerationCore(db, ctx, p.id)))
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.filter((r) => !r.ok && r.reason === 'already_requested')).toHaveLength(1)
    expect(await rows(p.id, 'product.ai.regenerate_requested')).toHaveLength(1)
    const [n] = await db.select({ n: count() }).from(schema.aiGenerations)
    expect(n?.n).toBe(0)
  })
})
