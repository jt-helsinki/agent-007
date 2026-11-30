// Task C04: generation persistence on real PostgreSQL (no provider is called): input read, the scoped-input row and its claim lease,
// conditional result writes, budget and backoff reads, request consumption, the base snapshot and the enqueue of the job.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { AI_IMAGE_LIMITS, AI_PROMPT_VERSION, AI_SCHEMA_VERSION } from '@marketplace/domain'
import {
  AI_ACTIONS, addProductImage, advanceBaseline, applySuggestionFields, claimGeneration, consumeRegenerationRequest, createProduct, dismissSuggestion, failGeneration,
  findActiveGeneration, findOpenRegenerationRequest, getSuggestionOverview, monthlySpendMicros, readGenerationInput, recentFailures, releaseGeneration, requestRegeneration,
  schema as s, startGeneration, succeedGeneration, supersedeStaleGenerations, updateProduct, withdrawRegeneration, claimGeneration as claim, type GenerationKey,
} from '../src/index.ts'
import { truncateGraphileTables } from '../src/testing.ts'
import { newUser, newWorkspace, openDb, resetTables, expectDbError, PG } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)
beforeEach(async () => {
  await resetTables(pool)
  await truncateGraphileTables(pool)
})

const sha = (n: number) => n.toString(16).padStart(64, '0')
const variant = (n: number, edge = 1600) => ({ variant: 'web-1600', key: `derivatives/w/p/${n}/web-1600.jpg`, mime: 'image/jpeg' as const, width: edge, height: 900, bytes: 1000, sha256: sha(n), recipe: 'r' })
const thumb = (n: number) => ({ variant: 'thumb-320', key: `derivatives/w/p/${n}/thumb-320.jpg`, mime: 'image/jpeg' as const, width: 320, height: 200, bytes: 100, sha256: sha(900 + n), recipe: 'r' })

async function world() {
  const ws = await newWorkspace(db)
  const user = await newUser(db)
  const base = { workspaceId: ws.id, actorUserId: user.id }
  const product = await createProduct(db, { ...base, originalTitle: 'Candle holder', title: 'Old title', description: null, category: 'Home', keywords: ['brass'], attributes: { Colour: 'Gold' }, currency: 'EUR' })
  return { ws, user, base, product }
}
async function photo(base: { workspaceId: string; actorUserId: string }, productId: string, n: number, over: Partial<Parameters<typeof addProductImage>[1]> = {}) {
  return addProductImage(db, {
    ...base, source: 'ui', productId, imageId: randomUUID(), storageKey: `originals/w/p/${n}.jpg`, sha256: sha(n), mime: 'image/jpeg', bytes: 5000, uploadState: 'uploaded', variants: [thumb(n), variant(n)], ...over,
  })
}
const keyOf = (workspaceId: string, productId: string, inputHash: string, model = 'm1'): GenerationKey => ({ workspaceId, productId, inputHash, provider: 'fixture', model })
const setAi = (workspaceId: string, value: unknown) => pool.query(`insert into settings (workspace_id, key, value) values ($1, 'ai.enabled', $2::jsonb) on conflict (workspace_id, key) do update set value = excluded.value`, [workspaceId, JSON.stringify(value)])
const row = async (id: string) => (await pool.query('select * from ai_generations where id = $1', [id])).rows[0]

describe('readGenerationInput', () => {
  it('returns null for a product of another workspace', async () => {
    const a = await world()
    expect(await readGenerationInput(db, randomUUID(), a.product.id)).toBeNull()
    expect(await readGenerationInput(db, a.ws.id, randomUUID())).toBeNull()
  })
  it('sends only ready photos as web-size derivatives, in order, at most the configured count and edge; never an original or a video', async () => {
    const { base, ws, product } = await world()
    for (let n = 1; n <= 6; n++) await photo(base, product.id, n)
    await photo(base, product.id, 20, { uploadState: 'pending', variants: [] })
    const input = (await readGenerationInput(db, ws.id, product.id))!
    expect(input.images).toHaveLength(AI_IMAGE_LIMITS.maxImages)
    expect(input.images.map((i) => i.sha256)).toEqual([1, 2, 3, 4].map(sha))
    expect(input.images.every((i) => i.key.startsWith('derivatives/') && i.key.endsWith('web-1600.jpg'))).toBe(true)
    expect(input.title).toBe('Old title')
  })
  it('skips a video, a failed photo, a derivative wider than the edge and a row without the web variant', async () => {
    const { base, ws, product } = await world()
    await photo(base, product.id, 1, { mediaKind: 'video', mime: 'video/mp4', uploadState: 'uploaded', variants: [] })
    await photo(base, product.id, 2, { uploadState: 'failed', variants: [] })
    await photo(base, product.id, 3, { variants: [variant(3, AI_IMAGE_LIMITS.maxEdge + 1)] })
    await photo(base, product.id, 4, { variants: [thumb(4)] })
    expect((await readGenerationInput(db, ws.id, product.id))!.images).toEqual([])
    await photo(base, product.id, 5)
    expect((await readGenerationInput(db, ws.id, product.id))!.images).toHaveLength(1)
  })
  it('hashes title and photos: stable, and a new photo or title changes it; falls back to the original title', async () => {
    const { base, ws, product } = await world()
    const h0 = (await readGenerationInput(db, ws.id, product.id))!.inputHash
    expect((await readGenerationInput(db, ws.id, product.id))!.inputHash).toBe(h0)
    await photo(base, product.id, 1)
    const h1 = (await readGenerationInput(db, ws.id, product.id))!.inputHash
    expect(h1).not.toBe(h0)
    await updateProduct(db, { ...base, id: product.id, expectedVersion: 2, patch: { title: 'New title' } })
    expect((await readGenerationInput(db, ws.id, product.id))!.inputHash).not.toBe(h1)
    await pool.query(`update products set title = null where id = $1`, [product.id])
    expect((await readGenerationInput(db, ws.id, product.id))!.title).toBe('Candle holder')
  })
})

describe('the generation row', () => {
  it('startGeneration writes a pending row with the base snapshot and the DATABASE clock; a second start returns the same row', async () => {
    const { ws, product } = await world()
    const input = (await readGenerationInput(db, ws.id, product.id))!
    const key = keyOf(ws.id, product.id, input.inputHash)
    const a = await startGeneration(db, key, input)
    expect(a.created).toBe(true)
    const r = await row(a.id)
    expect(r).toMatchObject({ status: 'pending', prompt_version: AI_PROMPT_VERSION, schema_version: AI_SCHEMA_VERSION, base_version: 1, attempts: 0, claim_token: null })
    expect(Object.keys(r.base_fields).sort()).toEqual(['attributes', 'category', 'condition', 'description', 'keywords', 'title'])
    expect(JSON.stringify(r.base_fields)).not.toContain('Old title')
    const clock = (await pool.query(`select abs(extract(epoch from (now() - $1::timestamptz))) < 5 as ok`, [r.created_at])).rows[0]
    expect(clock.ok).toBe(true)
    const b = await startGeneration(db, key, input)
    expect(b).toEqual({ id: a.id, created: false })
    expect(await findActiveGeneration(db, key)).toMatchObject({ id: a.id, status: 'pending' })
  })
  it('a different model is a different scope; a failed row releases the key', async () => {
    const { ws, product } = await world()
    const input = (await readGenerationInput(db, ws.id, product.id))!
    const a = await startGeneration(db, keyOf(ws.id, product.id, input.inputHash), input)
    const c = (await claim(db, ws.id, a.id))!
    const other = await startGeneration(db, keyOf(ws.id, product.id, input.inputHash, 'm2'), input)
    expect(other.created).toBe(true)
    expect(await failGeneration(db, ws.id, a.id, c.token, 'provider_error')).toBe(true)
    const again = await startGeneration(db, keyOf(ws.id, product.id, input.inputHash), input)
    expect(again.created).toBe(true)
    expect(again.id).not.toBe(a.id)
  })
  it('the claim is exclusive until the lease expires, counts attempts, and is released by releaseGeneration', async () => {
    const { ws, product } = await world()
    const input = (await readGenerationInput(db, ws.id, product.id))!
    const { id } = await startGeneration(db, keyOf(ws.id, product.id, input.inputHash), input)
    const first = (await claimGeneration(db, ws.id, id))!
    expect(first.attempts).toBe(1)
    expect(await claimGeneration(db, ws.id, id)).toBeNull()
    await pool.query(`update ai_generations set claimed_at = now() - interval '10 minutes' where id = $1`, [id])
    const second = (await claimGeneration(db, ws.id, id))!
    expect(second.attempts).toBe(2)
    expect(second.token).not.toBe(first.token)
    // the delivery that lost its lease cannot write
    expect(await succeedGeneration(db, ws.id, id, first.token, { title: 'x' }, {})).toBe(false)
    expect(await failGeneration(db, ws.id, id, first.token, 'timeout')).toBe(false)
    expect(await releaseGeneration(db, ws.id, id, first.token, 'timeout')).toBe(false)
    expect((await row(id)).status).toBe('pending')
    expect(await releaseGeneration(db, ws.id, id, second.token, 'rate_limited')).toBe(true)
    expect(await row(id)).toMatchObject({ status: 'pending', claim_token: null, claimed_at: null, error: 'rate_limited' })
    expect((await claimGeneration(db, ws.id, id))!.attempts).toBe(3)
  })
  it('a claim of another workspace or of a finished row is refused', async () => {
    const { ws, product } = await world()
    const input = (await readGenerationInput(db, ws.id, product.id))!
    const { id } = await startGeneration(db, keyOf(ws.id, product.id, input.inputHash), input)
    expect(await claimGeneration(db, randomUUID(), id)).toBeNull()
    const c = (await claimGeneration(db, ws.id, id))!
    expect(await succeedGeneration(db, ws.id, id, c.token, { title: 'x' }, {})).toBe(true)
    expect(await claimGeneration(db, ws.id, id)).toBeNull()
    expect(await succeedGeneration(db, ws.id, id, c.token, { title: 'y' }, {})).toBe(false)
  })
  it('succeed stores the payload, raw response, usage and the cost pair; fail stores only a code (never raw text in error)', async () => {
    const { ws, product } = await world()
    const input = (await readGenerationInput(db, ws.id, product.id))!
    const a = await startGeneration(db, keyOf(ws.id, product.id, input.inputHash), input)
    const c = (await claimGeneration(db, ws.id, a.id))!
    expect(await succeedGeneration(db, ws.id, a.id, c.token, { title: 'T' }, { rawResponse: { text: 'RAW' }, usage: { inputTokens: 10, outputTokens: 5 }, costMicros: 1234n, costCurrency: 'EUR' })).toBe(true)
    expect(await row(a.id)).toMatchObject({ status: 'succeeded', validated_suggestions: { title: 'T' }, raw_response: { text: 'RAW' }, usage: { inputTokens: 10, outputTokens: 5 }, cost_micros: '1234', cost_currency: 'EUR', error: null, claim_token: null })
    const input2 = { ...input, inputHash: 'h2' }
    const b = await startGeneration(db, keyOf(ws.id, product.id, 'h2'), input2)
    const c2 = (await claimGeneration(db, ws.id, b.id))!
    await failGeneration(db, ws.id, b.id, c2.token, 'invalid_output', { rawResponse: 'garbage', costMicros: null })
    expect(await row(b.id)).toMatchObject({ status: 'failed', error: 'invalid_output', raw_response: 'garbage', cost_micros: null, cost_currency: null })
  })
  it('the database refuses a free-text error, a half cost pair and a one-sided claim', async () => {
    const { ws, product } = await world()
    const ins = (over: string) => pool.query(`insert into ai_generations (workspace_id, product_id, input_hash, provider, model, prompt_version, schema_version, status ${over.split('|')[0]}) values ($1, $2, $3, 'p', 'm', 'v', 1, 'failed' ${over.split('|')[1]})`, [ws.id, product.id, randomUUID()])
    await expectDbError(ins(`, error|, 'The provider said: boom'`), { code: PG.check, constraint: 'ai_generations_error_is_code' })
    await expectDbError(ins(`, error|, 'Provider_Error'`), { code: PG.check, constraint: 'ai_generations_error_is_code' })
    await expectDbError(ins(`, claimed_at|, now()`), { code: PG.check, constraint: 'ai_generations_claim_pair' })
    await expectDbError(ins(`, attempts|, -1`), { code: PG.check, constraint: 'ai_generations_attempts_nonnegative' })
    await ins(`, error|, 'provider_error'`)
  })
  it('supersedeStaleGenerations fails pending rows of another input without a live lease, and keeps the kept and the leased ones', async () => {
    const { ws, product } = await world()
    const input = (await readGenerationInput(db, ws.id, product.id))!
    const mk = async (h: string) => (await startGeneration(db, keyOf(ws.id, product.id, h), input)).id
    const [keep, stale, leased, expired] = [await mk('h1'), await mk('h2'), await mk('h3'), await mk('h4')]
    await claimGeneration(db, ws.id, leased!)
    await claimGeneration(db, ws.id, expired!)
    await pool.query(`update ai_generations set claimed_at = now() - interval '10 minutes' where id = $1`, [expired])
    expect(await supersedeStaleGenerations(db, ws.id, product.id, keep!)).toBe(2)
    expect(await row(stale!)).toMatchObject({ status: 'failed', error: 'superseded' })
    expect(await row(expired!)).toMatchObject({ status: 'failed', error: 'superseded' })
    expect((await row(keep!)).status).toBe('pending')
    expect((await row(leased!)).status).toBe('pending')
  })
})

describe('budget and backoff reads', () => {
  const seed = (workspaceId: string, productId: string, over: { status?: string; error?: string | null; cost?: bigint | null; currency?: string; createdAt?: string; updatedAgo?: string }) =>
    pool.query(
      `insert into ai_generations (workspace_id, product_id, input_hash, provider, model, prompt_version, schema_version, status, error, cost_micros, cost_currency, validated_suggestions, created_at, updated_at)
       values ($1, $2, $3, 'fixture', 'm', 'v', 1, $4, $5, $6, $7, case when $4 = 'succeeded' then '{}'::jsonb end, ${over.createdAt ?? 'now()'}, now() - ${over.updatedAgo ?? "interval '0'"})`,
      [workspaceId, productId, randomUUID(), over.status ?? 'succeeded', over.error ?? null, over.cost ?? null, over.cost === null || over.cost === undefined ? null : (over.currency ?? 'EUR')],
    )
  it('sums this UTC month in the budget currency only, failed priced rows included, scoped to the workspace', async () => {
    const a = await world()
    await seed(a.ws.id, a.product.id, { cost: 100n })
    await seed(a.ws.id, a.product.id, { status: 'failed', error: 'invalid_output', cost: 50n })
    await seed(a.ws.id, a.product.id, { cost: 7n, currency: 'USD' })
    await seed(a.ws.id, a.product.id, { cost: 9_999n, createdAt: `date_trunc('month', timezone('UTC', now())) at time zone 'UTC' - interval '1 second'` })
    await seed(a.ws.id, a.product.id, { cost: 1n, createdAt: `date_trunc('month', timezone('UTC', now())) at time zone 'UTC'` })
    expect(await monthlySpendMicros(db, a.ws.id, 'EUR')).toBe(151n)
    expect(await monthlySpendMicros(db, a.ws.id, 'USD')).toBe(7n)
    expect(await monthlySpendMicros(db, a.ws.id, 'GBP')).toBe(0n)
    expect(await monthlySpendMicros(db, randomUUID(), 'EUR')).toBe(0n) // another workspace sees none of it
  })
  it('counts provider-side failures in a row up to the newest success and reports the remaining wait by the database clock', async () => {
    const { ws, product } = await world()
    expect(await recentFailures(db, ws.id, product.id)).toEqual({ failures: 0, sinceLastMs: null, waitMs: 0 })
    await seed(ws.id, product.id, { status: 'failed', error: 'timeout', createdAt: `now() - interval '5 hours'`, updatedAgo: `interval '5 hours'` })
    await seed(ws.id, product.id, { status: 'succeeded', createdAt: `now() - interval '4 hours'` })
    await seed(ws.id, product.id, { status: 'failed', error: 'provider_error', createdAt: `now() - interval '3 hours'`, updatedAgo: `interval '3 hours'` })
    await seed(ws.id, product.id, { status: 'failed', error: 'superseded', createdAt: `now() - interval '2 hours'` }) // not the provider's fault
    await seed(ws.id, product.id, { status: 'failed', error: 'budget_exceeded', createdAt: `now() - interval '90 minutes'` })
    const one = await recentFailures(db, ws.id, product.id)
    expect(one.failures).toBe(1)
    expect(one.waitMs).toBe(0) // the first failure waits for nothing
    await seed(ws.id, product.id, { status: 'failed', error: 'invalid_output', createdAt: `now() - interval '1 minute'`, updatedAgo: `interval '1 minute'` })
    const two = await recentFailures(db, ws.id, product.id)
    expect(two.failures).toBe(2)
    expect(two.sinceLastMs).toBeGreaterThanOrEqual(60_000)
    expect(two.waitMs).toBeGreaterThan(200_000)
    expect(two.waitMs).toBeLessThanOrEqual(240_000)
  })
  it('ignores pending rows and rows with a free-text-looking or unknown code', async () => {
    const { ws, product } = await world()
    await seed(ws.id, product.id, { status: 'pending' })
    await seed(ws.id, product.id, { status: 'failed', error: 'weird_code' })
    expect((await recentFailures(db, ws.id, product.id)).failures).toBe(0)
  })
})

describe('requests', () => {
  it('a request enqueues ONE ai.generate_suggestions job in its own transaction (queue ai:generate); the review sees it open', async () => {
    const { ws, base, product } = await world()
    await setAi(ws.id, { enabled: true })
    expect((await pool.query(`select count(*)::int as n from graphile_worker._private_jobs`)).rows[0].n).toBe(0)
    const r = await requestRegeneration(db, base && { ...base, productId: product.id })
    expect(r.kind).toBe('requested')
    const jobs = (await pool.query(`select (select identifier from graphile_worker._private_tasks t where t.id = j.task_id) as task, (select queue_name from graphile_worker._private_job_queues q where q.id = j.job_queue_id) as queue, key from graphile_worker._private_jobs j`)).rows
    expect(jobs).toEqual([{ task: 'ai.generate_suggestions', queue: 'ai:generate', key: `ai.generate_suggestions:${product.id}` }])
    expect((await pool.query(`select job_type, status from job_records`)).rows).toEqual([{ job_type: 'ai.generate_suggestions', status: 'queued' }])
    expect(await requestRegeneration(db, { ...base, productId: product.id })).toEqual({ kind: 'refused', reason: 'already_requested' })
    expect((await pool.query(`select count(*)::int as n from graphile_worker._private_jobs`)).rows[0].n).toBe(1)
  })
  it('a refused request enqueues nothing', async () => {
    const { base, product } = await world()
    expect(await requestRegeneration(db, { ...base, productId: product.id })).toEqual({ kind: 'refused', reason: 'ai_disabled' })
    expect((await pool.query(`select count(*)::int as n from graphile_worker._private_jobs`)).rows[0].n).toBe(0)
  })
  it('consuming closes exactly the request it names, for any outcome; a withdrawn request is not open; a newer request stays open', async () => {
    const { ws, base, product } = await world()
    await setAi(ws.id, { enabled: true })
    await requestRegeneration(db, { ...base, productId: product.id })
    const open = (await findOpenRegenerationRequest(db, ws.id, product.id))!
    expect(open).not.toBeNull()
    expect((await getSuggestionOverview(db, ws.id, product.id))!.requestedAt).toEqual(open.requestedAt)
    await consumeRegenerationRequest(db, { workspaceId: ws.id, productId: product.id, requestEventId: randomUUID(), outcome: 'cache_hit' }) // someone else's id: nothing closes
    expect(await findOpenRegenerationRequest(db, ws.id, product.id)).not.toBeNull()
    await consumeRegenerationRequest(db, { workspaceId: ws.id, productId: product.id, requestEventId: open.id, outcome: 'cache_hit', generationId: randomUUID() })
    expect(await findOpenRegenerationRequest(db, ws.id, product.id)).toBeNull()
    expect((await getSuggestionOverview(db, ws.id, product.id))!.requestedAt).toBeNull() // no request waiting forever, no row created
    const ev = (await pool.query(`select actor_type, change from audit_logs where action = $1`, [AI_ACTIONS.consumed])).rows
    expect(ev).toHaveLength(2)
    expect(ev[1]).toMatchObject({ actor_type: 'worker', change: { requestEventId: open.id, outcome: 'cache_hit', code: null, source: 'ai' } })
    await requestRegeneration(db, { ...base, productId: product.id })
    expect(await findOpenRegenerationRequest(db, ws.id, product.id)).not.toBeNull()
    await withdrawRegeneration(db, { ...base, productId: product.id })
    expect(await findOpenRegenerationRequest(db, ws.id, product.id)).toBeNull()
  })
  it('a request is only open for its own workspace and product', async () => {
    const a = await world()
    await setAi(a.ws.id, { enabled: true })
    await requestRegeneration(db, { ...a.base, productId: a.product.id })
    expect(await findOpenRegenerationRequest(db, randomUUID(), a.product.id)).toBeNull()
    expect(await findOpenRegenerationRequest(db, a.ws.id, randomUUID())).toBeNull()
  })
})

describe('the base snapshot and input hash drive staleness (C05 review points 2 and 5)', () => {
  async function snapshotRow(workspaceId: string, productId: string) {
    const input = (await readGenerationInput(db, workspaceId, productId))!
    const g = await startGeneration(db, keyOf(workspaceId, productId, input.inputHash), input)
    const c = (await claimGeneration(db, workspaceId, g.id))!
    await succeedGeneration(db, workspaceId, g.id, c.token, { title: 'New title', description: 'New description', keywords: ['brass', 'candle'] }, { usage: { inputTokens: 1, outputTokens: 1 }, costMicros: 10n, costCurrency: 'EUR' })
    return g.id
  }
  it('an unexplained change (a direct SQL edit, no audit, no version bump) marks exactly that field edited-since and applying it needs confirmation', async () => {
    const { ws, base, product } = await world()
    await setAi(ws.id, { enabled: true })
    const id = await snapshotRow(ws.id, product.id)
    expect((await getSuggestionOverview(db, ws.id, product.id))!.suggestion!.changedSince).toEqual([])
    await pool.query(`update products set description = 'edited behind the audit log' where id = $1`, [product.id])
    const o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.suggestion!.changedSince).toEqual(['description'])
    expect(o.suggestion!.comparisons.find((c) => c.field === 'description')!.status).toBe('stale')
    const r = await applySuggestionFields(db, { ...base, productId: product.id, generationId: id, expectedVersion: 1, fields: ['description'] })
    expect(r.kind).toBe('stale_fields')
  })
  it('photos or the title changing means the inputs changed (input hash), and a new request is allowed; a price edit does not', async () => {
    const { ws, base, product } = await world()
    await setAi(ws.id, { enabled: true })
    await snapshotRow(ws.id, product.id)
    expect((await getSuggestionOverview(db, ws.id, product.id))!.regenerate).toEqual({ allowed: false, reason: 'unchanged_input' })
    await updateProduct(db, { ...base, id: product.id, expectedVersion: 1, patch: { location: 'Shelf' } })
    expect((await getSuggestionOverview(db, ws.id, product.id))!.regenerate).toEqual({ allowed: false, reason: 'unchanged_input' })
    await photo(base, product.id, 1)
    expect((await getSuggestionOverview(db, ws.id, product.id))!.regenerate).toEqual({ allowed: true, reason: 'inputs_changed' })
  })
  it('a photo still being processed does not change the input; becoming ready does', async () => {
    const { ws, base, product } = await world()
    await setAi(ws.id, { enabled: true })
    await snapshotRow(ws.id, product.id)
    const { image } = await photo(base, product.id, 1, { uploadState: 'pending', variants: [] })
    expect((await getSuggestionOverview(db, ws.id, product.id))!.regenerate.allowed).toBe(false)
    await pool.query(`update product_images set upload_state = 'uploaded', variants = $2::jsonb where id = $1`, [image.id, JSON.stringify([thumb(1), variant(1)])])
    expect((await getSuggestionOverview(db, ws.id, product.id))!.regenerate).toEqual({ allowed: true, reason: 'inputs_changed' })
  })
  it('applying fields advances their baseline: they are not "edited since", other edits still are, and a dismissal still blocks apply', async () => {
    const { ws, base, product } = await world()
    await setAi(ws.id, { enabled: true })
    const id = await snapshotRow(ws.id, product.id)
    const r = await applySuggestionFields(db, { ...base, productId: product.id, generationId: id, expectedVersion: 1, fields: ['description', 'keywords'] })
    expect(r.kind).toBe('applied')
    const o = (await getSuggestionOverview(db, ws.id, product.id))!
    expect(o.suggestion!.changedSince).toEqual([])
    expect(o.suggestion!.appliedFields).toEqual(['description', 'keywords'])
    expect((await row(id)).base_version).toBe(2)
    await updateProduct(db, { ...base, id: product.id, expectedVersion: 2, patch: { category: 'Other' } })
    expect((await getSuggestionOverview(db, ws.id, product.id))!.suggestion!.changedSince).toEqual(['category'])
    await dismissSuggestion(db, { ...base, productId: product.id, generationId: id })
    expect(await applySuggestionFields(db, { ...base, productId: product.id, generationId: id, expectedVersion: 3, fields: ['title'] }).catch((e) => e.code)).toBe('suggestion_unavailable')
  })
  it('advanceBaseline leaves a row without a snapshot untouched', async () => {
    const { ws, product } = await world()
    const [legacy] = await db.insert(s.aiGenerations).values({ workspaceId: ws.id, productId: product.id, inputHash: 'h', provider: 'p', model: 'm', promptVersion: 'v', schemaVersion: 1, status: 'failed', error: 'timeout' }).returning()
    const [p] = await db.select().from(s.products)
    await advanceBaseline(db, legacy!.id, p!, ['title'])
    expect(await row(legacy!.id)).toMatchObject({ base_fields: null, base_version: null })
  })
  it('the database clock stamps created_at (the column default), not a JS date', async () => {
    const { ws, product } = await world()
    const input = (await readGenerationInput(db, ws.id, product.id))!
    const { id } = await startGeneration(db, keyOf(ws.id, product.id, input.inputHash), input)
    const same = (await pool.query(`select created_at = (select min(created_at) from ai_generations) as ok, created_at <= now() as past from ai_generations where id = $1`, [id])).rows[0]
    expect(same).toEqual({ ok: true, past: true })
  })
})
