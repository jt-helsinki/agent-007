import { randomUUID } from 'node:crypto'
import { count, eq, sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb, schema } from '@marketplace/db'
import { createProductCore, listProductAuditCore, getProductCore, updateProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput, updateProductInput } from '../src/server/product-schemas'
import { applySuggestionCore, dismissSuggestionCore, getSuggestionPanelCore, requestRegenerationCore } from '../src/server/suggestions.core'
import { applySuggestionInput, dismissSuggestionInput } from '../src/server/suggestion-schemas'
import { toClientError } from '../src/server/fn-errors'
import { setAiEnabled, seedGeneration } from './ai-test-helpers'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const newProduct = async (over: object = {}, c: Ctx = ctx) =>
  (await createProductCore(db, c, createProductInput.parse({ originalTitle: 'Brass holder', currency: 'EUR', category: 'Homeware', keywords: ['brass'], attributes: { Colour: 'Silver' }, ...over }))).product
const edit = (id: string, expectedVersion: number, patch: object) => updateProductCore(db, ctx, updateProductInput.parse({ id, expectedVersion, patch }))
const apply = (input: object, c: Ctx = ctx) => applySuggestionCore(db, c, applySuggestionInput.parse(input))
const panel = (id: string, c: Ctx = ctx) => getSuggestionPanelCore(db, c, id)
const auditRows = (productId: string) => db.select().from(schema.auditLogs).where(eq(schema.auditLogs.targetId, productId)).orderBy(schema.auditLogs.occurredAt)
const code = async (p: Promise<unknown>) => (await p.then(() => null, (e) => toClientError('t', e))) as Error | null

describe('panel data', () => {
  it('AI not set up: manual fallback state, no suggestion, regeneration refused as disabled', async () => {
    const p = await newProduct()
    const r = await panel(p.id)
    expect(r.ai).toEqual({ enabled: false, reason: 'not_configured' })
    expect(r.suggestion).toBeNull()
    expect(r.attempt).toBeNull()
    expect(r.regenerate).toMatchObject({ allowed: false, reason: 'ai_disabled' })
  })

  it('distinguishes disabled from an unreadable setting, and enabled with no suggestion yet', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, false)
    expect((await panel(p.id)).ai.reason).toBe('disabled')
    await setAiEnabled(ctx.workspace.id, 'invalid')
    expect((await panel(p.id)).ai.reason).toBe('not_configured')
    await setAiEnabled(ctx.workspace.id, true)
    const r = await panel(p.id)
    expect(r.ai).toEqual({ enabled: true, reason: 'enabled' })
    expect(r.regenerate).toMatchObject({ allowed: true, reason: 'no_suggestion' })
  })

  it('shows the newest readable suggestion with provenance, display-safe usage and cost, per-field comparison, and never the raw response', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    const r = await panel(p.id)
    expect(r.productVersion).toBe(1)
    expect(r.suggestion).toMatchObject({ generationId: g.id, provider: 'fixture-provider', model: 'fixture-model', usage: { inputTokens: 1800, outputTokens: 420 }, cost: { micros: '12300', currency: 'EUR' }, appliedFields: [] })
    expect(r.suggestion!.verificationItems).toEqual(['Age', 'Whether it is solid brass', 'Height'])
    expect(r.suggestion!.defects).toEqual(['Light tarnish on the base'])
    const byField = Object.fromEntries(r.suggestion!.fields.map((f) => [f.field, f]))
    expect(byField.title).toMatchObject({ status: 'adds', current: null, suggested: 'Brass candle holder, two arm' })
    expect(byField.category).toMatchObject({ status: 'same' })
    expect(byField.keywords).toMatchObject({ status: 'adds', added: ['candle', 'holder'] })
    expect(byField.attributes).toMatchObject({ status: 'replaces', added: ['Material'], changed: ['Colour'] })
    expect(byField.condition).toMatchObject({ note: expect.stringContaining('not visible') })
    expect(byField.attributes!.unknown).toEqual(['Year made'])
    expect(JSON.stringify(r)).not.toContain('RAW-PROVIDER-TEXT')
  })

  it('a running or failed newer attempt is shown next to the previous suggestion; an unlisted error code never reaches the client (free text is refused by the database)', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    await seedGeneration(ctx.workspace.id, p.id, { createdAt: new Date(Date.now() - 7_200_000) })
    await seedGeneration(ctx.workspace.id, p.id, { status: 'failed', error: 'sk_leak_not_a_known_code', createdAt: new Date(Date.now() - 600_000) })
    const r = await panel(p.id)
    expect(r.suggestion).not.toBeNull()
    expect(r.attempt).toMatchObject({ status: 'failed', reason: 'failed', errorCode: null })
    expect(JSON.stringify(r)).not.toContain('sk_leak')
    await expect(seedGeneration(ctx.workspace.id, p.id, { status: 'failed', error: 'Provider said: key sk-LEAK was refused' })).rejects.toThrow() // ai_generations_error_is_code
    expect(r.regenerate).toMatchObject({ allowed: true, reason: 'previous_failed' })
    await seedGeneration(ctx.workspace.id, p.id, { status: 'pending', createdAt: new Date(Date.now() - 300_000) })
    const pending = await panel(p.id)
    expect(pending.attempt?.status).toBe('pending')
    expect(pending.regenerate).toMatchObject({ allowed: false, reason: 'generation_in_progress' })
  })

  it('failure with only a failed row: attempt with a safe code; an unreadable saved result counts as failed', async () => {
    const p = await newProduct()
    await seedGeneration(ctx.workspace.id, p.id, { status: 'failed', error: 'provider_timeout' })
    expect((await panel(p.id)).attempt).toMatchObject({ status: 'failed', errorCode: 'provider_timeout' })
    await resetAll(); ctx = await seedOwner()
    const q = await newProduct()
    await seedGeneration(ctx.workspace.id, q.id, { content: 'garbage' })
    const r = await panel(q.id)
    expect(r.suggestion).toBeNull()
    expect(r.attempt).toMatchObject({ status: 'failed', reason: 'unreadable' })
  })
})

describe('applySuggestionFields', () => {
  it('writes ONLY the selected fields, bumps the version once, and records product.update (source ai, actor user) plus product.ai.apply with before and after', async () => {
    const p = await newProduct({ description: 'My own words' })
    const g = await seedGeneration(ctx.workspace.id, p.id)
    const before = await getProductCore(db, ctx, p.id)
    const r = await apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title', 'keywords'] })
    expect(r).toMatchObject({ ok: true, unchanged: false, appliedFields: ['title', 'keywords'], replacedStale: [], editImpact: { kind: 'material' } })
    const after = (await getProductCore(db, ctx, p.id)).product
    expect(after.version).toBe(2)
    expect(after.title).toBe('Brass candle holder, two arm')
    expect(after.keywords).toEqual(['brass', 'candle', 'holder'])
    // untouched: description (suggestion had one), condition, category, attributes
    expect(after.description).toBe('My own words')
    expect(after.condition).toBeNull()
    expect(after.attributes).toEqual(before.product.attributes)

    const rows = await auditRows(p.id)
    const update = rows.find((x) => x.action === 'product.update')!
    expect(update).toMatchObject({ actorType: 'user', actorUserId: ctx.userId })
    expect(update.change).toMatchObject({ source: 'ai', fields: { title: { from: null, to: 'Brass candle holder, two arm' } }, versionFrom: 1, versionTo: 2 })
    const ap = rows.find((x) => x.action === 'product.ai.apply')!
    expect(ap).toMatchObject({ actorType: 'user', actorUserId: ctx.userId, correlationId: update.correlationId })
    // The apply event holds only what the product.update event does not: which generation, which fields, which stale fields were replaced.
    expect(ap.change).toEqual({ source: 'ai', generationId: g.id, fields: ['title', 'keywords'], replacedStale: [] })
    // the applied fields now read as applied; applying them again changes nothing and writes nothing
    const again = await panel(p.id)
    expect(again.suggestion!.appliedFields).toEqual(['title', 'keywords'])
    expect(again.suggestion!.fields.find((f) => f.field === 'title')!.status).toBe('same')
    expect(await apply({ productId: p.id, generationId: g.id, expectedVersion: 2, fields: ['title'] })).toMatchObject({ ok: true, unchanged: true, skippedFields: ['title'] })
    expect((await auditRows(p.id)).length).toBe(rows.length)
  })

  it('attributes are additive and unknown values are never written', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    await apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['attributes'] })
    const attrs = (await getProductCore(db, ctx, p.id)).product.attributes
    expect(attrs).toEqual({ Colour: 'Gold', Material: 'Brass' }) // Colour was replaced (shown before applying), 'Year made' (null) never written
    expect(attrs).not.toHaveProperty('Year made')
  })

  it('a field edited since the suggestion is flagged stale and needs explicit confirmation; unconfirmed apply writes nothing', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id) // generated an hour ago
    const edited = await edit(p.id, 1, { title: 'My own title' })
    expect(edited.ok && edited.product.version).toBe(2)
    const r = await panel(p.id)
    expect(r.suggestion!.fields.find((f) => f.field === 'title')).toMatchObject({ status: 'stale', changedSince: true, current: 'My own title' })
    expect(r.suggestion!.fields.find((f) => f.field === 'description')!.changedSince).toBe(false)

    const refused = await apply({ productId: p.id, generationId: g.id, expectedVersion: 2, fields: ['title', 'description'] })
    expect(refused).toMatchObject({ ok: false, code: 'stale_fields', fields: ['title'] })
    const unchanged = (await getProductCore(db, ctx, p.id)).product
    expect(unchanged.title).toBe('My own title')
    expect(unchanged.description).toBeNull()
    expect(unchanged.version).toBe(2)
    expect((await auditRows(p.id)).filter((x) => x.action.startsWith('product.ai'))).toHaveLength(0)

    // confirming a DIFFERENT field does not confirm this one
    expect(await apply({ productId: p.id, generationId: g.id, expectedVersion: 2, fields: ['title'], confirmStale: ['description'] })).toMatchObject({ ok: false, code: 'stale_fields' })

    const ok = await apply({ productId: p.id, generationId: g.id, expectedVersion: 2, fields: ['title', 'description'], confirmStale: ['title'] })
    expect(ok).toMatchObject({ ok: true, appliedFields: ['title', 'description'], replacedStale: ['title'] })
    expect((await getProductCore(db, ctx, p.id)).product.title).toBe('Brass candle holder, two arm')
    const ap = (await auditRows(p.id)).find((x) => x.action === 'product.ai.apply')!
    expect(ap.change).toMatchObject({ replacedStale: ['title'] })
    expect((await auditRows(p.id)).find((x) => x.action === 'product.update' && (x.change as { source?: string }).source === 'ai')!.change).toMatchObject({ fields: { title: { from: 'My own title' } } })
  })

  it('applying this suggestion does not make its own fields stale, but a later manual edit does', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    await apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] })
    const r = await panel(p.id)
    expect(r.suggestion!.fields.every((f) => !f.changedSince)).toBe(true)
    await edit(p.id, 2, { description: 'Edited later' })
    const s = (await panel(p.id)).suggestion!
    expect(s.fields.find((f) => f.field === 'description')).toMatchObject({ changedSince: true, status: 'stale' })
    expect(s.fields.find((f) => f.field === 'title')!.changedSince).toBe(false)
  })

  it('an edit made BEFORE the suggestion was generated is not stale', async () => {
    const p = await newProduct()
    await edit(p.id, 1, { title: 'Early manual title' })
    const g = await seedGeneration(ctx.workspace.id, p.id, { createdAt: new Date(Date.now() + 60_000) })
    expect(g.id).toBeTruthy()
    const s = (await panel(p.id)).suggestion!
    expect(s.fields.find((f) => f.field === 'title')).toMatchObject({ changedSince: false, status: 'replaces' })
  })

  it('a version conflict changes nothing and returns the latest product', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    await edit(p.id, 1, { location: 'Shelf 2' })
    const r = await apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] })
    expect(r).toMatchObject({ ok: false, code: 'version_conflict', latest: { version: 2 } })
    expect((await getProductCore(db, ctx, p.id)).product.title).toBeNull()
    expect((await auditRows(p.id)).filter((x) => x.action.startsWith('product.ai'))).toHaveLength(0)
  })

  it('refuses a field the suggestion does not provide, and unknown input keys (a client workspace id)', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id, { content: { title: 'Only a title' } })
    expect((await code(apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['description'] })))?.message).toBe('field_not_suggested')
    expect(applySuggestionInput.safeParse({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: [], }).success).toBe(false)
    expect(applySuggestionInput.safeParse({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['price'] }).success).toBe(false)
    expect(applySuggestionInput.safeParse({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'], workspaceId: randomUUID() }).success).toBe(false)
    expect((await getProductCore(db, ctx, p.id)).product.version).toBe(1)
  })

  it('failed, pending, unreadable and dismissed generations cannot be applied', async () => {
    const p = await newProduct()
    const failed = await seedGeneration(ctx.workspace.id, p.id, { status: 'failed' })
    const pending = await seedGeneration(ctx.workspace.id, p.id, { status: 'pending' })
    const bad = await seedGeneration(ctx.workspace.id, p.id, { content: 'garbage' })
    for (const g of [failed, pending, bad]) expect((await code(apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] })))?.message).toBe('suggestion_unavailable')
    const good = await seedGeneration(ctx.workspace.id, p.id)
    await dismissSuggestionCore(db, ctx, dismissSuggestionInput.parse({ productId: p.id, generationId: good.id }))
    expect((await code(apply({ productId: p.id, generationId: good.id, expectedVersion: 1, fields: ['title'] })))?.message).toBe('suggestion_unavailable')
  })

  it('is one atomic transaction: when the apply audit cannot be written, neither the product change nor its audit event remains', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    await db.execute(sql`create or replace function c05_fail_apply() returns trigger language plpgsql as $$ begin if new.action = 'product.ai.apply' then raise exception 'forced'; end if; return new; end $$`)
    await db.execute(sql`create trigger c05_fail_apply before insert on audit_logs for each row execute function c05_fail_apply()`)
    try {
      const failure = await code(apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title', 'keywords'] }))
      expect(failure?.message).toBe('internal_error')
    } finally {
      await db.execute(sql`drop trigger if exists c05_fail_apply on audit_logs`)
      await db.execute(sql`drop function if exists c05_fail_apply()`)
    }
    const after = (await getProductCore(db, ctx, p.id)).product
    expect(after).toMatchObject({ version: 1, title: null, keywords: ['brass'] })
    expect((await auditRows(p.id)).map((x) => x.action)).toEqual(['product.create'])
  })

  it('another workspace cannot read, apply or dismiss: the same not_found for a wrong product and a wrong generation', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    const other = await secondWorkspace()
    const foreign: Ctx = { userId: ctx.userId, workspace: other }
    expect((await code(panel(p.id, foreign)))?.message).toBe('not_found')
    expect((await code(apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] }, foreign)))?.message).toBe('not_found')
    expect((await code(applySuggestionCore(db, foreign, applySuggestionInput.parse({ productId: randomUUID(), generationId: g.id, expectedVersion: 1, fields: ['title'] }))))?.message).toBe('not_found')
    expect((await code(dismissSuggestionCore(db, foreign, dismissSuggestionInput.parse({ productId: p.id, generationId: g.id }))))?.message).toBe('not_found')
    expect((await code(requestRegenerationCore(db, foreign, p.id)))?.message).toBe('not_found')
    // a product of the other workspace with this workspace's generation id
    const q = await newProduct({ originalTitle: 'Other' }, foreign)
    expect((await code(apply({ productId: q.id, generationId: g.id, expectedVersion: 1, fields: ['title'] }, foreign)))?.message).toBe('not_found')
    expect((await getProductCore(db, ctx, p.id)).product.version).toBe(1)
  })
})

describe('dismiss', () => {
  it('records once, hides the suggestion, keeps the row, and a newer suggestion replaces it', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    const g = await seedGeneration(ctx.workspace.id, p.id)
    const input = dismissSuggestionInput.parse({ productId: p.id, generationId: g.id })
    expect(await dismissSuggestionCore(db, ctx, input)).toEqual({ ok: true, alreadyDismissed: false })
    expect(await dismissSuggestionCore(db, ctx, input)).toEqual({ ok: true, alreadyDismissed: true })
    const rows = (await auditRows(p.id)).filter((x) => x.action === 'product.ai.dismiss')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actorType: 'user', actorUserId: ctx.userId })
    const r = await panel(p.id)
    expect(r.suggestion).toBeNull()
    expect(r.dismissedAt).not.toBeNull()
    expect(r.regenerate).toMatchObject({ allowed: false, reason: 'dismissed' })
    const [row] = await db.select({ n: count() }).from(schema.aiGenerations)
    expect(row?.n).toBe(1)
    const newer = await seedGeneration(ctx.workspace.id, p.id, { createdAt: new Date() })
    expect((await panel(p.id)).suggestion?.generationId).toBe(newer.id)
  })

  it('only a succeeded suggestion can be dismissed', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id, { status: 'failed' })
    expect((await code(dismissSuggestionCore(db, ctx, dismissSuggestionInput.parse({ productId: p.id, generationId: g.id }))))?.message).toBe('suggestion_unavailable')
  })
})

describe('regeneration requests', () => {
  const generations = async () => (await db.select({ n: count() }).from(schema.aiGenerations))[0]!.n

  it('refuses when AI is off and records nothing', async () => {
    const p = await newProduct()
    expect(await requestRegenerationCore(db, ctx, p.id)).toEqual({ ok: false, reason: 'ai_disabled' })
    expect((await auditRows(p.id)).map((x) => x.action)).toEqual(['product.create'])
  })

  it('records ONE request (audit event, actor user) and creates no generation; a second click is refused as already requested', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    const r = await requestRegenerationCore(db, ctx, p.id)
    expect(r).toMatchObject({ ok: true, reason: 'no_suggestion' })
    expect(await generations()).toBe(0)
    expect(await requestRegenerationCore(db, ctx, p.id)).toEqual({ ok: false, reason: 'already_requested' })
    const events = (await auditRows(p.id)).filter((x) => x.action === 'product.ai.regenerate_requested')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ actorType: 'user', actorUserId: ctx.userId })
    expect((await panel(p.id)).requestedAt).not.toBeNull()
    // C04 starts a generation: the request is consumed
    await seedGeneration(ctx.workspace.id, p.id, { status: 'pending', createdAt: new Date(Date.now() + 5_000) })
    expect((await panel(p.id)).requestedAt).toBeNull()
  })

  it('unchanged input reuses the saved suggestion (refused with the reason and last cost); changed photos or title allow a request', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    await seedGeneration(ctx.workspace.id, p.id)
    const first = await panel(p.id)
    expect(first.regenerate).toMatchObject({ allowed: false, reason: 'unchanged_input', lastCost: { micros: '12300', currency: 'EUR' } })
    expect(await requestRegenerationCore(db, ctx, p.id)).toEqual({ ok: false, reason: 'unchanged_input' })
    // a description edit is not an input
    await edit(p.id, 1, { description: 'Notes' })
    expect((await panel(p.id)).regenerate.reason).toBe('unchanged_input')
    await edit(p.id, 2, { title: 'A better title' })
    expect((await panel(p.id)).regenerate).toMatchObject({ allowed: true, reason: 'inputs_changed' })
    expect(await requestRegenerationCore(db, ctx, p.id)).toMatchObject({ ok: true, reason: 'inputs_changed' })
  })

  it('applying a suggested title is not a changed input', async () => {
    const p = await newProduct()
    await setAiEnabled(ctx.workspace.id, true)
    const g = await seedGeneration(ctx.workspace.id, p.id)
    await apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] })
    expect((await panel(p.id)).regenerate).toMatchObject({ allowed: false, reason: 'unchanged_input' })
  })

  it('history shows the apply and update events', async () => {
    const p = await newProduct()
    const g = await seedGeneration(ctx.workspace.id, p.id)
    await apply({ productId: p.id, generationId: g.id, expectedVersion: 1, fields: ['title'] })
    const history = await listProductAuditCore(db, ctx, { productId: p.id })
    expect(history.items.map((i) => i.action)).toEqual(expect.arrayContaining(['product.ai.apply', 'product.update', 'product.create']))
  })
})
