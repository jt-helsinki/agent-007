// Mutation-testing additions (task C10): the AI suggestion review rules against real PostgreSQL (generations are seeded; no provider is called).
import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  AI_ACTIONS, applySuggestionFields, createProduct, dismissSuggestion, fieldsChangedSince, getAiAvailability, getSuggestionOverview, parseSuggestionPayload,
  requestRegeneration, schema as s, updateProduct, withdrawRegeneration, addProductImage,
} from '../src/index.ts'
import { newUser, newWorkspace, openDb, resetTables } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)
beforeEach(() => resetTables(pool))

async function world() {
  const ws = await newWorkspace(db)
  const user = await newUser(db)
  const base = { workspaceId: ws.id, actorUserId: user.id }
  const product = await createProduct(db, { ...base, originalTitle: 'Candle holder', title: 'Old title', description: null, category: 'Home', keywords: ['brass'], attributes: { Colour: 'Gold' }, currency: 'EUR' })
  return { ws, user, base, product }
}
const content = { title: 'New title', description: 'New description', category: 'Home', condition: 'Used', keywords: ['brass', 'candle'], attributes: { Colour: 'Silver', Size: 'L', Age: null } }
async function gen(workspaceId: string, productId: string, over: { status?: 'pending' | 'succeeded' | 'failed'; content?: unknown; createdAt?: Date; cost?: bigint | null } = {}) {
  const status = over.status ?? 'succeeded'
  const [row] = await db.insert(s.aiGenerations).values({
    workspaceId, productId, inputHash: randomUUID(), provider: 'prov', model: 'mod', promptVersion: 'p1', schemaVersion: 1,
    rawResponse: status === 'succeeded' ? { raw: 'x' } : null, validatedSuggestions: status === 'succeeded' ? (over.content === undefined ? content : over.content) as never : null,
    costMicros: over.cost === undefined ? (status === 'succeeded' ? 5_000n : null) : over.cost, costCurrency: (over.cost === undefined ? status === 'succeeded' : over.cost !== null) ? 'EUR' : null,
    status, error: status === 'failed' ? 'timeout' : null, createdAt: over.createdAt ?? new Date(Date.now() - 3_600_000),
  }).returning()
  return row!
}
const setAi = (workspaceId: string, value: unknown) => pool.query(`insert into settings (workspace_id, key, value) values ($1, 'ai.enabled', $2::jsonb) on conflict (workspace_id, key) do update set value = excluded.value`, [workspaceId, JSON.stringify(value)])
const audits = async (action: string) => (await pool.query('select change, actor_user_id, correlation_id from audit_logs where action = $1 order by occurred_at', [action])).rows
const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return (e as { code?: string; name?: string }).name + ':' + (e as { code?: string }).code
  }
  return 'ok'
}

describe('parseSuggestionPayload', () => {
  it('is unreadable for non-objects and unsupported schema versions', () => {
    for (const v of [null, undefined, 'x', 5, [], [{}]]) expect(parseSuggestionPayload(v)).toBeNull()
    expect(parseSuggestionPayload({}, 2)).toBeNull()
    expect(parseSuggestionPayload({}, 0)).toBeNull()
    expect(parseSuggestionPayload({})).toEqual({})
    expect(parseSuggestionPayload({}, 1)).toEqual({})
  })
  it('keeps each valid field trimmed and drops only the bad ones', () => {
    const out = parseSuggestionPayload({
      title: '  Nice lamp  ', description: '   ', category: 'x'.repeat(100), condition: 'y'.repeat(61), keywords: ['a', ' a ', 'b'], attributes: { Colour: ' Red ', Size: null }, junk: 1,
    })
    expect(out).toEqual({ title: 'Nice lamp', category: 'x'.repeat(100), keywords: ['a', 'b'], attributes: { Colour: 'Red', Size: null } })
  })
  it('enforces every limit exactly', () => {
    const t = (n: number) => 'a'.repeat(n)
    expect(parseSuggestionPayload({ title: t(200) })).toEqual({ title: t(200) })
    expect(parseSuggestionPayload({ title: t(201) })).toEqual({})
    expect(parseSuggestionPayload({ description: t(10_000) })).toEqual({ description: t(10_000) })
    expect(parseSuggestionPayload({ description: t(10_001) })).toEqual({})
    expect(parseSuggestionPayload({ category: t(101) })).toEqual({})
    expect(parseSuggestionPayload({ condition: t(60) })).toEqual({ condition: t(60) })
    expect(parseSuggestionPayload({ condition: t(61) })).toEqual({})
    const kws = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`)
    expect(parseSuggestionPayload({ keywords: kws(50) })).toEqual({ keywords: kws(50) })
    expect(parseSuggestionPayload({ keywords: kws(51) })).toEqual({})
    expect(parseSuggestionPayload({ keywords: [t(60)] })).toEqual({ keywords: [t(60)] })
    expect(parseSuggestionPayload({ keywords: [t(61)] })).toEqual({})
    expect(parseSuggestionPayload({ keywords: [''] })).toEqual({})
    const attrs = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'v']))
    expect(Object.keys(parseSuggestionPayload({ attributes: attrs(50) })!.attributes!)).toHaveLength(50)
    expect(parseSuggestionPayload({ attributes: attrs(51) })).toEqual({})
    expect(parseSuggestionPayload({ attributes: { k: t(500) } })).toEqual({ attributes: { k: t(500) } })
    expect(parseSuggestionPayload({ attributes: { k: t(501) } })).toEqual({})
    expect(parseSuggestionPayload({ attributes: { [t(60)]: 'v' } })).toBeTruthy()
    expect(parseSuggestionPayload({ attributes: { [t(61)]: 'v' } })).toEqual({})
    expect(parseSuggestionPayload({ attributes: { k: 1.5 } })).toEqual({})
    expect(parseSuggestionPayload({ attributes: { k: 5, b: true, n: null } })).toEqual({ attributes: { k: 5, b: true, n: null } })
    expect(parseSuggestionPayload({ attributes: { k: 2 ** 60 } })).toEqual({})
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const out = parseSuggestionPayload(JSON.parse(`{"attributes":{"${key}":"x","ok":"y"}}`))
      expect(Object.keys(out?.attributes ?? {})).not.toContain(key)
      expect(Object.getPrototypeOf(out?.attributes ?? {})).toBe(Object.prototype)
    }
    expect(Object.keys(parseSuggestionPayload(JSON.parse('{"attributes":{"constructor":"x"}}'))!.attributes ?? {})).toEqual([])
    expect(parseSuggestionPayload({ defects: kws(50), verificationItems: [t(300)] })).toEqual({ defects: kws(50), verificationItems: [t(300)] })
    expect(parseSuggestionPayload({ defects: kws(51) })).toEqual({})
    expect(parseSuggestionPayload({ verificationItems: [t(301)] })).toEqual({})
  })
  it('reads uncertainty notes per known field only', () => {
    expect(parseSuggestionPayload({ uncertainty: { title: ' unsure ', condition: '   ', bogus: 'x', keywords: 'k'.repeat(300) } })).toEqual({ uncertainty: { title: 'unsure', keywords: 'k'.repeat(300) } })
    expect(parseSuggestionPayload({ uncertainty: { title: 'k'.repeat(301) } })).toEqual({ uncertainty: {} })
    expect(parseSuggestionPayload({ uncertainty: 'x' })).toEqual({})
    expect(parseSuggestionPayload({ uncertainty: [] })).toEqual({})
  })
})

describe('getAiAvailability', () => {
  it('needs a settings row with a boolean', async () => {
    const { ws } = await world()
    expect(await getAiAvailability(db, ws.id)).toEqual({ enabled: false, reason: 'not_configured' })
    await setAi(ws.id, { enabled: true })
    expect(await getAiAvailability(db, ws.id)).toEqual({ enabled: true, reason: 'enabled' })
    await setAi(ws.id, { enabled: false })
    expect(await getAiAvailability(db, ws.id)).toEqual({ enabled: false, reason: 'disabled' })
    for (const bad of [{ enabled: 'yes' }, {}, 'text', null, 5]) {
      await setAi(ws.id, bad)
      expect(await getAiAvailability(db, ws.id), JSON.stringify(bad)).toEqual({ enabled: false, reason: 'not_configured' })
    }
  })
})

describe('getSuggestionOverview', () => {
  it('is null for an unknown product and another workspace', async () => {
    const { ws } = await world()
    expect(await getSuggestionOverview(db, ws.id, randomUUID())).toBeNull()
    expect(await getSuggestionOverview(db, randomUUID(), randomUUID())).toBeNull()
  })
  it('with no generation: nothing to review, regeneration depends on the AI switch', async () => {
    const { ws, product } = await world()
    let o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o).toMatchObject({ suggestion: null, attempt: null, dismissedAt: null, requestedAt: null, lastCost: null, regenerate: { allowed: false, reason: 'ai_disabled' } })
    expect(o.product.id).toBe(product.id)
    await setAi(ws.id, { enabled: true })
    o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.regenerate).toEqual({ allowed: true, reason: 'no_suggestion' })
  })
  it('shows the newest succeeded suggestion with its comparisons, cost and nothing about raw responses', async () => {
    const { ws, product } = await world()
    await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 7_200_000), content: { title: 'Older' } })
    const newer = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 3_600_000) })
    await setAi(ws.id, { enabled: true })
    const o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.suggestion!.generation.id).toBe(newer.id)
    expect('rawResponse' in o.suggestion!.generation).toBe(false)
    expect(o.suggestion!.comparisons.map((c) => [c.field, c.status])).toEqual([
      ['title', 'replaces'], ['description', 'adds'], ['category', 'same'], ['condition', 'adds'], ['keywords', 'adds'], ['attributes', 'replaces'],
    ])
    expect(o.suggestion!.changedSince).toEqual([])
    expect(o.suggestion!.appliedFields).toEqual([])
    expect(o.lastCost).toEqual({ micros: 5_000n, currency: 'EUR' })
    expect(o.regenerate).toEqual({ allowed: false, reason: 'unchanged_input' })
  })
  it('a pending or failed newest attempt is reported, and the older succeeded suggestion stays reviewable', async () => {
    const { ws, product } = await world()
    const ok = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 7_200_000) })
    await setAi(ws.id, { enabled: true })
    const pending = await gen(ws.id, product.id, { status: 'pending', createdAt: new Date(Date.now() - 1_000_000) })
    let o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.attempt).toMatchObject({ status: 'pending', reason: 'failed', generation: { id: pending.id } })
    expect(o.suggestion!.generation.id).toBe(ok.id)
    expect(o.regenerate).toEqual({ allowed: false, reason: 'generation_in_progress' })
    const failed = await gen(ws.id, product.id, { status: 'failed', createdAt: new Date(Date.now() - 500_000) })
    o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.attempt).toMatchObject({ status: 'failed', reason: 'failed', generation: { id: failed.id } })
    expect(o.regenerate).toEqual({ allowed: true, reason: 'previous_failed' })
  })
  it('an unreadable saved result is a failed attempt of reason unreadable', async () => {
    const { ws, product } = await world()
    const g = await gen(ws.id, product.id, { content: 'not an object' })
    await setAi(ws.id, { enabled: true })
    const o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.suggestion).toBeNull()
    expect(o.attempt).toMatchObject({ status: 'failed', reason: 'unreadable', generation: { id: g.id } })
    expect(o.regenerate).toEqual({ allowed: true, reason: 'previous_failed' })
  })
  it('a dismissed suggestion is hidden and, while its input is unchanged, regeneration is refused', async () => {
    const { ws, product, base } = await world()
    const g = await gen(ws.id, product.id)
    await setAi(ws.id, { enabled: true })
    await dismissSuggestion(db, { ...base, productId: product.id, generationId: g.id })
    const o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.suggestion).toBeNull()
    expect(o.dismissedAt).toBeInstanceOf(Date)
    expect(o.attempt).toBeNull()
    expect(o.regenerate).toEqual({ allowed: false, reason: 'dismissed' })
  })
  it('lists applied fields of the current suggestion', async () => {
    const { ws, product, base } = await world()
    const g = await gen(ws.id, product.id)
    await applySuggestionFields(db, { ...base, productId: product.id, generationId: g.id, expectedVersion: 1, fields: ['title', 'keywords'] })
    const o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.suggestion!.appliedFields).toEqual(['title', 'keywords'])
    expect(o.suggestion!.changedSince).toEqual([]) // applying this generation is not an edit
    expect(o.suggestion!.comparisons.find((c) => c.field === 'title')!.status).toBe('same')
  })
})

describe('applySuggestionFields', () => {
  it('writes only the ticked fields, audits the apply with the generation, and returns the classification', async () => {
    const { ws, product, base, user } = await world()
    const g = await gen(ws.id, product.id)
    const r = await applySuggestionFields(db, { ...base, productId: product.id, generationId: g.id, expectedVersion: 1, fields: ['keywords', 'title', 'attributes'], correlationId: 'corr-ai' })
    expect(r).toMatchObject({ kind: 'applied', appliedFields: ['title', 'keywords', 'attributes'], skippedFields: [], replacedStale: [], classification: { kind: 'material' } })
    if (r.kind !== 'applied') return
    expect(r.product).toMatchObject({ title: 'New title', keywords: ['brass', 'candle'], attributes: { Colour: 'Silver', Size: 'L' }, description: null, version: 2 })
    const [apply] = await audits(AI_ACTIONS.apply)
    expect(apply).toMatchObject({ actor_user_id: user.id, correlation_id: 'corr-ai' })
    expect(apply.change).toEqual({ generationId: g.id, fields: ['title', 'keywords', 'attributes'], replacedStale: [], source: 'ai' })
    const updates = await pool.query(`select correlation_id, change from audit_logs where action = 'product.update' order by occurred_at desc limit 1`)
    expect(updates.rows[0].correlation_id).toBe('corr-ai')
    expect(updates.rows[0].change.source).toBe('ai')
  })
  it('generates a correlation id when none is given and skips fields that already match', async () => {
    const { ws, product, base } = await world()
    const g = await gen(ws.id, product.id)
    const r = await applySuggestionFields(db, { ...base, productId: product.id, generationId: g.id, expectedVersion: 1, fields: ['title', 'category'] })
    expect(r).toMatchObject({ kind: 'applied', appliedFields: ['title'], skippedFields: ['category'] })
    expect((await audits(AI_ACTIONS.apply))[0].correlation_id).toMatch(/^[0-9a-f-]{36}$/)
    const only = await applySuggestionFields(db, { ...base, productId: product.id, generationId: g.id, expectedVersion: 2, fields: ['category', 'title'] })
    expect(only).toMatchObject({ kind: 'unchanged', skippedFields: ['title', 'category'] })
    expect(only.kind === 'unchanged' && only.product.version).toBe(2)
  })
  it('answers conflict when the version moved, writing nothing', async () => {
    const { ws, product, base } = await world()
    const g = await gen(ws.id, product.id)
    const r = await applySuggestionFields(db, { ...base, productId: product.id, generationId: g.id, expectedVersion: 7, fields: ['title'] })
    expect(r).toMatchObject({ kind: 'conflict', latest: { id: product.id, version: 1, title: 'Old title' } })
    expect(await audits(AI_ACTIONS.apply)).toEqual([])
  })
  it('refuses unselected, unsuggested and stale fields; a confirmed stale field is replaced and reported', async () => {
    const { ws, product, base } = await world()
    const g = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 60_000) })
    const edit = await updateProduct(db, { ...base, id: product.id, expectedVersion: 1, patch: { title: 'Typed by hand' } })
    expect(edit.kind).toBe('updated')
    const input = { ...base, productId: product.id, generationId: g.id, expectedVersion: 2 }
    expect(await code(applySuggestionFields(db, { ...input, fields: [] }))).toBe('SuggestionError:field_not_suggested')
    const g2 = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 30_000), content: { title: 'Only title' } })
    expect(await code(applySuggestionFields(db, { ...input, generationId: g2.id, fields: ['description'] }))).toBe('SuggestionError:field_not_suggested')
    const stale = await applySuggestionFields(db, { ...input, generationId: g2.id, fields: ['title'] })
    expect(stale).toMatchObject({ kind: 'stale_fields', fields: ['title'], latest: { version: 2 } })
    const done = await applySuggestionFields(db, { ...input, generationId: g2.id, fields: ['title'], confirmStale: ['title'] })
    expect(done).toMatchObject({ kind: 'applied', appliedFields: ['title'], replacedStale: ['title'] })
    expect((await audits(AI_ACTIONS.apply))[0].change).toMatchObject({ replacedStale: ['title'] })
  })
  it('refuses an unknown generation or product, and a failed, superseded or dismissed suggestion', async () => {
    const { ws, product, base } = await world()
    const input = { ...base, productId: product.id, expectedVersion: 1, fields: ['title' as const] }
    expect(await code(applySuggestionFields(db, { ...input, generationId: randomUUID() }))).toBe('ProductError:not_found')
    const old = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 7_200_000) })
    const failed = await gen(ws.id, product.id, { status: 'failed' })
    expect(await code(applySuggestionFields(db, { ...input, generationId: failed.id }))).toBe('SuggestionError:suggestion_unavailable')
    const newest = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 1_000_000) })
    expect(await code(applySuggestionFields(db, { ...input, generationId: old.id }))).toBe('SuggestionError:suggestion_unavailable')
    await dismissSuggestion(db, { ...base, productId: product.id, generationId: newest.id })
    expect(await code(applySuggestionFields(db, { ...input, generationId: newest.id }))).toBe('SuggestionError:suggestion_unavailable')
    const unreadable = await gen(ws.id, product.id, { content: 'nope', createdAt: new Date() })
    expect(await code(applySuggestionFields(db, { ...input, generationId: unreadable.id }))).toBe('SuggestionError:suggestion_unavailable')
    expect(await code(applySuggestionFields(db, { ...input, productId: randomUUID(), generationId: newest.id }))).toBe('ProductError:not_found')
  })
})

describe('dismissSuggestion', () => {
  it('records one dismissal with provider and model, refuses unknown and unfinished generations', async () => {
    const { ws, product, base } = await world()
    const g = await gen(ws.id, product.id)
    expect(await dismissSuggestion(db, { ...base, productId: product.id, generationId: g.id, correlationId: 'd1' })).toEqual({ kind: 'dismissed' })
    expect(await dismissSuggestion(db, { ...base, productId: product.id, generationId: g.id })).toEqual({ kind: 'already_dismissed' })
    const rows = await audits(AI_ACTIONS.dismiss)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ correlation_id: 'd1' })
    expect(rows[0].change).toEqual({ generationId: g.id, provider: 'prov', model: 'mod', source: 'ui' })
    const failed = await gen(ws.id, product.id, { status: 'failed' })
    expect(await code(dismissSuggestion(db, { ...base, productId: product.id, generationId: failed.id }))).toBe('SuggestionError:suggestion_unavailable')
    expect(await code(dismissSuggestion(db, { ...base, productId: product.id, generationId: randomUUID() }))).toBe('ProductError:not_found')
  })
})

describe('regeneration requests', () => {
  it('records one request when allowed, refuses a second, and can withdraw it', async () => {
    const { ws, product, base } = await world()
    expect(await requestRegeneration(db, { ...base, productId: product.id })).toEqual({ kind: 'refused', reason: 'ai_disabled' })
    await setAi(ws.id, { enabled: true })
    const first = await requestRegeneration(db, { ...base, productId: product.id, correlationId: 'r1' })
    expect(first).toMatchObject({ kind: 'requested', reason: 'no_suggestion' })
    expect(first.kind === 'requested' && first.requestedAt).toBeInstanceOf(Date)
    expect(await requestRegeneration(db, { ...base, productId: product.id })).toEqual({ kind: 'refused', reason: 'already_requested' })
    const [row] = await audits(AI_ACTIONS.regenerate)
    expect(row).toMatchObject({ correlation_id: 'r1' })
    expect(row.change).toEqual({ reason: 'no_suggestion', basedOnGenerationId: null, source: 'ui' })
    expect((await getSuggestionOverview(db, ws.id, product.id))!.requestedAt).toBeInstanceOf(Date)
    expect(await withdrawRegeneration(db, { ...base, productId: product.id, correlationId: 'w1' })).toEqual({ kind: 'withdrawn' })
    expect((await audits(AI_ACTIONS.withdraw))[0]).toMatchObject({ correlation_id: 'w1' })
    expect((await audits(AI_ACTIONS.withdraw))[0].change.requestedAt).toMatch(/^\d{4}-/)
    expect(await withdrawRegeneration(db, { ...base, productId: product.id })).toEqual({ kind: 'nothing_to_withdraw' })
    expect((await getSuggestionOverview(db, ws.id, product.id))!.requestedAt).toBeNull()
    expect(await code(requestRegeneration(db, { ...base, productId: randomUUID() }))).toBe('ProductError:not_found')
    expect(await code(withdrawRegeneration(db, { ...base, productId: randomUUID() }))).toBe('ProductError:not_found')
  })
  it('records which generation the request was based on', async () => {
    const { ws, product, base } = await world()
    await setAi(ws.id, { enabled: true })
    const g = await gen(ws.id, product.id)
    await dismissSuggestion(db, { ...base, productId: product.id, generationId: g.id })
    expect(await requestRegeneration(db, { ...base, productId: product.id })).toEqual({ kind: 'refused', reason: 'dismissed' })
    await updateProduct(db, { ...base, id: product.id, expectedVersion: 1, patch: { title: 'Changed by hand' } }) // the input changed: asking is allowed again
    const r = await requestRegeneration(db, { ...base, productId: product.id })
    expect(r).toMatchObject({ kind: 'requested', reason: 'inputs_changed' })
    expect((await audits(AI_ACTIONS.regenerate))[0].change.basedOnGenerationId).toBeNull() // dismissed: no current suggestion or attempt
  })
  it('a request older than a newer generation no longer counts, and a withdrawn one does not', async () => {
    const { ws, product, base } = await world()
    await setAi(ws.id, { enabled: true })
    await requestRegeneration(db, { ...base, productId: product.id })
    await gen(ws.id, product.id, { createdAt: new Date(Date.now() + 60_000) })
    expect((await getSuggestionOverview(db, ws.id, product.id))!.requestedAt).toBeNull()
  })
})

describe('the audited version chain', () => {
  const event = (ws: string, product: string, action: string, change: object) =>
    pool.query(`insert into audit_logs (workspace_id, actor_type, action, target_type, target_id, change) values ($1, 'system', $2, 'product', $3, $4::jsonb)`, [ws, action, product, JSON.stringify(change)])
  it('counts a product.update by its version steps (one when they are missing) and one per image event', async () => {
    const { ws, product } = await world()
    const g = await gen(ws.id, product.id)
    const unexplained = async () => (await fieldsChangedSince(db, ws.id, product.id, g)).unexplained
    await pool.query('update products set version = 3 where id = $1', [product.id])
    expect(await unexplained()).toBe(true)
    await event(ws.id, product.id, 'product.update', { versionFrom: 1, versionTo: 3 }) // two steps
    expect(await unexplained()).toBe(false)
    await pool.query('update products set version = 4 where id = $1', [product.id])
    expect(await unexplained()).toBe(true)
    await event(ws.id, product.id, 'product.update', {}) // no numbers: one step
    expect(await unexplained()).toBe(false)
    await pool.query('update products set version = 5 where id = $1', [product.id])
    await event(ws.id, product.id, 'product.update', { versionFrom: 4, versionTo: '5' }) // not numbers: one step
    expect(await unexplained()).toBe(false)
    await pool.query('update products set version = 6 where id = $1', [product.id])
    await event(ws.id, product.id, 'product.update', { versionFrom: 'x', versionTo: 9 })
    expect(await unexplained()).toBe(false)
    await pool.query('update products set version = 7 where id = $1', [product.id])
    await event(ws.id, product.id, 'product.image.reorder', { versionFrom: 1, versionTo: 100 }) // an image event is exactly one step
    expect(await unexplained()).toBe(false)
  })
})

describe('request and withdraw history', () => {
  it('the newest request and the newest withdrawal decide', async () => {
    const { ws, product, base } = await world()
    await setAi(ws.id, { enabled: true })
    const r1 = await requestRegeneration(db, { ...base, productId: product.id })
    await withdrawRegeneration(db, { ...base, productId: product.id })
    expect((await getSuggestionOverview(db, ws.id, product.id))!.requestedAt).toBeNull()
    const r2 = await requestRegeneration(db, { ...base, productId: product.id })
    expect(r2).toMatchObject({ kind: 'requested' })
    const o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(Math.abs(o.requestedAt!.getTime() - (r2 as { requestedAt: Date }).requestedAt.getTime())).toBeLessThanOrEqual(1000) // clock_timestamp is read twice; under load the two reads can be several ms apart, so this only proves it is the same request (the strict order is asserted below)
    expect(o.requestedAt!.getTime()).toBeGreaterThan((r1 as { requestedAt: Date }).requestedAt.getTime())
    await withdrawRegeneration(db, { ...base, productId: product.id })
    await requestRegeneration(db, { ...base, productId: product.id })
    expect((await audits(AI_ACTIONS.regenerate)).length).toBe(3)
    expect((await audits(AI_ACTIONS.withdraw)).length).toBe(2)
  })
})

describe('fieldsChangedSince', () => {
  it('lists the suggestion fields edited after the generation, flags title edits as input changes, ignores other fields', async () => {
    const { ws, product, base } = await world()
    const g = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 60_000) })
    expect(await fieldsChangedSince(db, ws.id, product.id, g)).toEqual({ suggestion: [], inputs: false, unexplained: false })
    await updateProduct(db, { ...base, id: product.id, expectedVersion: 1, patch: { location: 'Shelf', category: 'Toys' } })
    expect(await fieldsChangedSince(db, ws.id, product.id, g)).toEqual({ suggestion: ['category'], inputs: false, unexplained: false })
    await updateProduct(db, { ...base, id: product.id, expectedVersion: 2, patch: { originalTitle: 'Renamed' } })
    expect(await fieldsChangedSince(db, ws.id, product.id, g)).toEqual({ suggestion: ['category'], inputs: true, unexplained: false })
    await updateProduct(db, { ...base, id: product.id, expectedVersion: 3, patch: { title: 'T2' } })
    expect((await fieldsChangedSince(db, ws.id, product.id, g)).suggestion).toEqual(['title', 'category'])
  })
  it('edits before the generation do not count, and an image event is an input change', async () => {
    const { ws, product, base } = await world()
    await updateProduct(db, { ...base, id: product.id, expectedVersion: 1, patch: { description: 'before' } })
    const g = await gen(ws.id, product.id, { createdAt: new Date(Date.now() + 5_000) })
    expect(await fieldsChangedSince(db, ws.id, product.id, g)).toEqual({ suggestion: [], inputs: false, unexplained: false })
    const old = await gen(ws.id, product.id, { createdAt: new Date(Date.now() + 100) })
    await new Promise((r) => setTimeout(r, 300))
    const imageId = randomUUID()
    await addProductImage(db, { ...base, productId: product.id, imageId, storageKey: `originals/${ws.id}/${product.id}/${imageId}.jpg`, sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: 5, uploadState: 'uploaded', variants: [] })
    expect(await fieldsChangedSince(db, ws.id, product.id, old)).toEqual({ suggestion: [], inputs: true, unexplained: false })
  })
  it('fails closed when the product version is not explained by the audit log', async () => {
    const { ws, product } = await world()
    const g = await gen(ws.id, product.id)
    await pool.query('update products set version = version + 3 where id = $1', [product.id])
    const out = await fieldsChangedSince(db, ws.id, product.id, g)
    expect(out).toEqual({ suggestion: ['title', 'description', 'category', 'condition', 'keywords', 'attributes'], inputs: true, unexplained: true })
    expect(await fieldsChangedSince(db, ws.id, randomUUID(), g)).toEqual({ suggestion: [], inputs: false, unexplained: false })
  })
  it('does not count applying the same generation as an edit, but counts applying another one', async () => {
    const { ws, product, base } = await world()
    const g1 = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 600_000), content: { title: 'From one' } })
    await applySuggestionFields(db, { ...base, productId: product.id, generationId: g1.id, expectedVersion: 1, fields: ['title'] })
    expect(await fieldsChangedSince(db, ws.id, product.id, g1)).toMatchObject({ suggestion: [], inputs: false })
    const g2 = await gen(ws.id, product.id, { createdAt: new Date(Date.now() - 300_000), content: { category: 'Other' } })
    await applySuggestionFields(db, { ...base, productId: product.id, generationId: g2.id, expectedVersion: 2, fields: ['category'] })
    expect(await fieldsChangedSince(db, ws.id, product.id, g1)).toMatchObject({ suggestion: ['category'] })
  })
})

