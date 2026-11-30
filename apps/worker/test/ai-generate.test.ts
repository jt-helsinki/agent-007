// `ai.generate_suggestions` (task C04) on real PostgreSQL as the app role, a real FilesystemStorage and the FIXTURE provider (scripted where a
// test needs a failure). No network, no key. The handler is called directly; one test goes through the real queue.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { AI_ACTIONS, NonRetryableError, recordAudit, requestRegeneration, strictSuggestionPayloadSchema } from '@marketplace/db'
import { AI_IMAGE_LIMITS, computeInputHash } from '@marketplace/domain'
import { derivativeKey, FilesystemStorage, type Storage } from '@marketplace/storage'
import { aiGenerateSuggestions } from '../src/ai/generate.ts'
import { createFixtureProvider, fixtureAnswer, FIXTURE_MODEL, type FixtureBehaviour } from '../src/ai/fixture-provider.ts'
import { AiProviderError, type AiRequest, type AiRuntime } from '../src/ai/provider.ts'
import { REGISTERED_PROVIDERS, resolveProvider } from '../src/ai/registry.ts'
import { readAiSettings, readSettings, ConfigError } from '../src/config.ts'
import type { WorkerServices } from '../src/media/services.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { makeContext, seedProduct, type Seeded } from '../test-support/media.ts'
import { ledgerRow, openPools, prepare, skipDb, until, appUrl, type Handles } from '../test-support/helpers.ts'

const TITLE = 'Secret brass candle holder'
let h: Handles
let workspaceId: string
let userId: string
let seeded: Seeded
let productId: string
let dir: string
let storage: FilesystemStorage
let reads: string[]
let running: RunningWorker | undefined

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await h?.close()
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  await h.owner.query('create unique index if not exists workspaces_single on workspaces ((true))')
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('ai test') returning id`)).rows[0].id as string
  userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
  seeded = await seedProduct(h.owner, workspaceId)
  productId = seeded.productId
  await h.owner.query(`update products set title = $2 where id = $1`, [productId, TITLE])
  dir = mkdtempSync(join(tmpdir(), 'ai-gen-'))
  storage = new FilesystemStorage(join(dir, 'storage'))
  reads = []
  await setAi(true)
})
afterEach(async () => {
  await running?.stop()
  running = undefined
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const setAi = async (enabled: boolean) => {
  await h.owner.query(`insert into settings (workspace_id, key, value) values ($1, 'ai.enabled', $2::jsonb) on conflict (workspace_id, key) do update set value = excluded.value`, [workspaceId, JSON.stringify({ enabled })])
}
/** A ready photo: a stored web-size derivative (real bytes, real sha-256) and a `product_images` row that points at it. An ORIGINAL is never written: reading one would fail the test. */
async function photo(n: number, over: { state?: string; kind?: string; corrupt?: boolean; missing?: boolean } = {}): Promise<string> {
  const imageId = randomUUID()
  const bytes = Buffer.from(`web-size-bytes-${n}-${randomUUID()}`)
  const key = derivativeKey({ workspaceId, productId, imageId, variant: 'web-1600', ext: 'jpg' })
  if (!over.missing) await storage.put(key, bytes, { maxBytes: 1_000_000 })
  const sha = over.corrupt ? 'f'.repeat(64) : createHash('sha256').update(bytes).digest('hex')
  const video = over.kind === 'video'
  await h.owner.query(
    `insert into product_images (id, workspace_id, product_id, storage_key, sha256, mime, bytes, position, is_primary, upload_state, media_kind, variants)
     values ($1, $2, $3, $4, $5, $6, 5000, $7, false, $8, $9, $10::jsonb)`,
    [imageId, workspaceId, productId, `originals/${workspaceId}/${productId}/${imageId}.${video ? 'mp4' : 'jpg'}`, sha, video ? 'video/mp4' : 'image/jpeg', n, over.state ?? 'uploaded', over.kind ?? 'image',
     JSON.stringify(video || over.state === 'pending' ? [] : [{ variant: 'web-1600', key, mime: 'image/jpeg', width: 1200, height: 800, bytes: bytes.length, sha256: sha, recipe: 'r' }])],
  )
  return imageId
}
const spyStorage = (): Storage =>
  new Proxy(storage, { get: (t, p, r) => (p === 'get' ? (key: string, o?: never) => (reads.push(key), t.get(key, o)) : Reflect.get(t, p, r)) }) as Storage

type Provider = ReturnType<typeof createFixtureProvider>
const runtime = (provider: Provider | undefined, over: Partial<AiRuntime> = {}): AiRuntime => ({ provider, monthlyBudgetMicros: 10_000_000n, budgetCurrency: 'EUR', callTimeoutMs: 5_000, ...over })
const fixture = (behaviour?: FixtureBehaviour, model?: string) => createFixtureProvider({ currency: 'EUR', behaviour, model })
const counting = (inner?: FixtureBehaviour) => {
  const seen: AiRequest[] = []
  const behaviour: FixtureBehaviour = (request, o) => (seen.push(request), inner ? inner(request, o) : fixtureAnswer(request, 'EUR'))
  return { behaviour, seen }
}
const services = (ai: AiRuntime | undefined): WorkerServices => ({ storage: spyStorage(), ai } as WorkerServices)
let lines: string[] = []
const run = (ai: AiRuntime | undefined, over: Parameters<typeof makeContext>[2] = {}, ws = workspaceId) => {
  const context = makeContext(h.appDb, services(ai), { maxAttempts: 4, ...over })
  lines = context.lines
  return aiGenerateSuggestions({ workspaceId: ws, productId }, context)
}
const request = async () => {
  const r = await requestRegeneration(h.appDb, { workspaceId, actorUserId: userId, productId })
  assert.equal(r.kind, 'requested', JSON.stringify(r))
}
/** A request event written directly (the product page would refuse a second one for an unchanged input). */
const rawRequest = () => h.appDb.transaction((tx) => recordAudit(tx, { workspaceId, actor: { type: 'user', userId }, source: 'ui', action: AI_ACTIONS.regenerate, targetType: 'product', targetId: productId, change: { reason: 'test' } }))
const gens = async () => (await h.owner.query('select * from ai_generations where product_id = $1 order by created_at, id', [productId])).rows as Array<Record<string, any>>
const consumed = async () => (await h.owner.query(`select change from audit_logs where action = $1 order by occurred_at`, [AI_ACTIONS.consumed])).rows.map((r) => r.change as Record<string, unknown>)
const jobs = async () => (await h.owner.query(`select key, extract(epoch from (run_at - now()))::float8 as due_in_s from graphile_worker.jobs where task_identifier = 'ai.generate_suggestions'`)).rows as Array<{ key: string; due_in_s: number }>
const open = async () => (await h.owner.query(`select count(*)::int as n from audit_logs where action = $1`, [AI_ACTIONS.regenerate])).rows[0].n as number

describe('success', { skip: skipDb }, () => {
  test('one provider call: a validated payload, usage and cost stored, the raw answer kept, the request consumed, only web-size derivatives read', async () => {
    const ids = [await photo(0), await photo(1)]
    await request()
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)))
    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.images.length, 2)
    assert.deepEqual(seen[0]!.images.map((i) => i.id), ids)
    assert.ok(reads.length === 2 && reads.every((k) => k.startsWith('derivatives/') && k.endsWith('/web-1600.jpg')), `reads: ${reads}`)
    const [row] = await gens()
    assert.equal(row!.status, 'succeeded')
    assert.equal(row!.provider, 'fixture')
    assert.equal(row!.model, FIXTURE_MODEL)
    assert.equal(row!.schema_version, 1)
    assert.equal(row!.prompt_version, 'suggest-1')
    assert.equal(row!.input_hash, computeInputHash({ title: TITLE, imageHashes: (await h.owner.query('select sha256 from product_images order by position')).rows.map((r) => r.sha256) }))
    assert.deepEqual(row!.usage, { inputTokens: 200, outputTokens: 60 })
    assert.equal(row!.cost_micros, '1500')
    assert.equal(row!.cost_currency, 'EUR')
    assert.equal(row!.error, null)
    assert.equal(row!.attempts, 1)
    assert.equal(row!.claim_token, null)
    assert.ok(strictSuggestionPayloadSchema.safeParse(row!.validated_suggestions).success)
    assert.equal(row!.validated_suggestions.title, null) // unknown stays null, never invented
    assert.deepEqual(row!.validated_suggestions.keywords, ['secret', 'brass', 'candle', 'holder'])
    assert.equal(row!.raw_response.fixture, true)
    assert.equal(row!.base_version, 1)
    const note = (await h.owner.query(`select kind, params, dedup_key from notifications`)).rows
    assert.deepEqual(note.map((n) => [n.kind, n.params, n.dedup_key]), [['ai_ready', { productId, revision: row!.id }, `ai_ready:${productId}:${row!.id}`]])
    assert.deepEqual(await consumed(), [{ requestEventId: (await h.owner.query(`select id from audit_logs where action = $1`, [AI_ACTIONS.regenerate])).rows[0].id, outcome: 'generated', generationId: row!.id, code: null, source: 'ai' }])
  })
  test('the model sees the title as delimited data and the logs carry no title, prompt or bytes', async () => {
    await photo(0)
    await request()
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)))
    assert.match(seen[0]!.user, /<seller_title>\nSecret brass candle holder\n<\/seller_title>/)
    const text = lines.join('\n')
    assert.ok(!text.includes('Secret') && !text.includes('web-size-bytes') && !text.includes('seller_title'), text)
  })
  test('at most the configured number of photos, ready ones only, in order; a video, a pending photo and a failed one are never sent', async () => {
    const ids: string[] = []
    for (let n = 0; n < AI_IMAGE_LIMITS.maxImages + 2; n++) ids.push(await photo(n))
    await photo(50, { state: 'pending' })
    await photo(51, { kind: 'video' })
    await photo(52, { state: 'failed' })
    await request()
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)))
    assert.deepEqual(seen[0]!.images.map((i) => i.id), ids.slice(0, AI_IMAGE_LIMITS.maxImages))
    assert.ok(seen[0]!.images.every((i) => i.width <= AI_IMAGE_LIMITS.maxEdge && i.height <= AI_IMAGE_LIMITS.maxEdge))
  })
  test('a request for another workspace id finds nothing: scoped by workspace', async () => {
    await photo(0)
    await request()
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)), {}, randomUUID())
    assert.equal(seen.length, 0)
    assert.equal((await gens()).length, 0)
    assert.equal((await consumed()).length, 0)
  })
})

describe('request, cache and redelivery', { skip: skipDb }, () => {
  test('no open request (never made, withdrawn, or already served) does nothing; a redelivered job after success makes no second call or row', async () => {
    await photo(0)
    const { behaviour, seen } = counting()
    const ai = runtime(fixture(behaviour))
    await run(ai)
    assert.equal(seen.length, 0)
    await request()
    await run(ai)
    await run(ai) // redelivery
    await run(ai)
    assert.equal(seen.length, 1)
    assert.equal((await gens()).length, 1)
    assert.equal((await consumed()).length, 1)
  })
  test('cache hit: an unchanged input answers a new request with NO provider call and no new row, and the request is consumed (not waiting forever)', async () => {
    await photo(0)
    await request()
    const { behaviour, seen } = counting()
    const ai = runtime(fixture(behaviour))
    await run(ai)
    await rawRequest()
    await run(ai)
    assert.equal(seen.length, 1)
    assert.equal((await gens()).length, 1)
    const events = await consumed()
    assert.equal(events.length, 2)
    assert.equal(events[1]!.outcome, 'cache_hit')
    assert.equal(events[1]!.generationId, (await gens())[0]!.id)
    const [overview] = (await h.owner.query(`select count(*)::int as n from audit_logs where action = $1`, [AI_ACTIONS.consumed])).rows
    assert.equal(overview.n, 2)
  })
  test('a changed title or photo is a new input: a new call and a second row; another model is its own cache scope', async () => {
    await photo(0)
    await request()
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)))
    await h.owner.query(`update products set title = 'Different title' where id = $1`, [productId])
    await rawRequest()
    await run(runtime(fixture(behaviour)))
    await photo(1)
    await rawRequest()
    await run(runtime(fixture(behaviour)))
    await rawRequest()
    await run(runtime(fixture(behaviour, 'fixture-2')))
    assert.equal(seen.length, 4)
    assert.equal((await gens()).length, 4)
    assert.ok((await gens()).every((g) => g.status === 'succeeded'))
  })
  test('claim lease: two deliveries at once call the provider once; the loser re-schedules under the same job key and writes nothing', async () => {
    await photo(0)
    await request()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const { behaviour, seen } = counting(async (r) => (await gate, fixtureAnswer(r, 'EUR')))
    const ai = runtime(fixture(behaviour))
    const first = run(ai)
    await until('the first delivery to call the provider', async () => seen.length === 1)
    await run(ai) // the second delivery sees the live lease
    assert.equal(seen.length, 1)
    assert.ok(lines.some((l) => l.includes('leased by another attempt')))
    const waiting = (await jobs()).filter((j) => j.key === `ai.generate_suggestions:${productId}`)
    assert.ok(waiting.length >= 1 && waiting.every((j) => j.due_in_s > 60), JSON.stringify(waiting))
    release()
    await first
    assert.equal((await gens()).length, 1)
    assert.equal((await gens())[0]!.status, 'succeeded')
    assert.equal((await consumed()).length, 1)
  })
  test('a crashed delivery: a pending row whose lease expired is taken over (attempt 2) and finishes', async () => {
    await photo(0)
    await request()
    const first = counting(() => { throw new AiProviderError('provider_error') })
    await assert.rejects(run(runtime(fixture(first.behaviour))), /provider_error/)
    const [row] = await gens()
    assert.equal(row!.status, 'pending')
    await h.owner.query(`update ai_generations set claimed_at = now() - interval '10 minutes', claim_token = gen_random_uuid() where id = $1`, [row!.id]) // as if a worker died holding it
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)), { attempt: 2 })
    assert.equal(seen.length, 1)
    const rows = await gens()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.status, 'succeeded')
    assert.equal(rows[0]!.attempts, 2)
  })
  test('a lease that is still live is respected (nothing runs, the request stays open)', async () => {
    await photo(0)
    await request()
    const input = counting(() => { throw new AiProviderError('provider_error') })
    await assert.rejects(run(runtime(fixture(input.behaviour))))
    await h.owner.query(`update ai_generations set claimed_at = now(), claim_token = gen_random_uuid()`)
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)), { attempt: 2 })
    assert.equal(seen.length, 0)
    assert.equal((await consumed()).length, 0)
  })
  test('a stale pending row for an OLD input (the product changed between attempts) is failed `superseded`', async () => {
    await photo(0)
    await request()
    const first = counting(() => { throw new AiProviderError('provider_error') })
    await assert.rejects(run(runtime(fixture(first.behaviour))))
    await h.owner.query(`update products set title = 'Changed meanwhile' where id = $1`, [productId])
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)), { attempt: 2 })
    const rows = await gens()
    assert.deepEqual(rows.map((r) => [r.status, r.error]), [['failed', 'superseded'], ['succeeded', null]])
    assert.equal(seen.length, 1)
  })
})

describe('switches and configuration at pickup', { skip: skipDb }, () => {
  test('AI switched off after the request: re-checked at pickup, consumed `ai_disabled`, no row, no call', async () => {
    await photo(0)
    await request()
    await setAi(false)
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)))
    assert.equal(seen.length, 0)
    assert.equal((await gens()).length, 0)
    assert.equal((await consumed())[0]!.outcome, 'ai_disabled')
  })
  test('no provider (AI_PROVIDER unset or unknown): consumed `provider_unavailable`, nothing leaves the machine', async () => {
    await photo(0)
    await request()
    await run(runtime(undefined))
    assert.equal((await gens()).length, 0)
    assert.equal((await consumed())[0]!.outcome, 'provider_unavailable')
    assert.equal(reads.length, 0)
    await rawRequest()
    await run(undefined) // no runtime at all
    assert.equal((await consumed())[1]!.outcome, 'provider_unavailable')
  })
  test('a withdrawn request is not served', async () => {
    await photo(0)
    await request()
    await h.appDb.transaction((tx) => recordAudit(tx, { workspaceId, actor: { type: 'user', userId }, action: AI_ACTIONS.withdraw, targetType: 'product', targetId: productId, change: {} }))
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)))
    assert.equal(seen.length, 0)
    assert.equal(await open(), 1)
    assert.equal((await consumed()).length, 0)
  })
})

describe('budget', { skip: skipDb }, () => {
  const seedSpend = (micros: bigint, currency = 'EUR') =>
    h.owner.query(
      `insert into ai_generations (workspace_id, product_id, input_hash, provider, model, prompt_version, schema_version, status, validated_suggestions, cost_micros, cost_currency)
       values ($1, $2, $3, 'fixture', 'old', 'v', 1, 'succeeded', '{}'::jsonb, $4, $5)`, [workspaceId, productId, randomUUID(), micros, currency])
  const refused = async (ai: AiRuntime, why: string) => {
    await photo(0)
    await rawRequest()
    const { behaviour, seen } = counting()
    await assert.rejects(run({ ...ai, provider: fixture(behaviour) }), new RegExp(why))
    assert.equal(seen.length, 0, 'the provider must not be called')
    const rows = (await gens()).filter((r) => r.model === 'fixture-1')
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.status, 'failed')
    assert.equal(rows[0]!.error, 'budget_exceeded')
    const events = await consumed()
    assert.deepEqual([events[0]!.outcome, events[0]!.code], ['budget_exceeded', 'budget_exceeded'])
  }
  test('no budget configured (0) refuses', async () => refused(runtime(undefined, { monthlyBudgetMicros: 0n }), 'no_budget'))
  test('monthly budget: spend plus the estimate over the budget refuses', async () => {
    await seedSpend(9_000n)
    await refused(runtime(undefined, { monthlyBudgetMicros: 10_000n }), 'monthly')
  })
  test('per-generation ceiling: an estimate above a quarter of the budget refuses', async () => refused(runtime(undefined, { monthlyBudgetMicros: 4_000n }), 'per_generation'))
  test('other currencies and last month do not count; within budget runs and the cost counts afterwards', async () => {
    await seedSpend(9_999_999n, 'USD')
    await photo(0)
    await rawRequest()
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour), { monthlyBudgetMicros: 10_000n }))
    assert.equal(seen.length, 1)
    assert.equal((await gens()).find((r) => r.model === 'fixture-1')!.cost_micros, '1250')
  })
  test('a provider priced in another currency than AI_BUDGET_CURRENCY is refused before any call', async () => {
    await photo(0)
    await rawRequest()
    const { behaviour, seen } = counting()
    await assert.rejects(run(runtime(createFixtureProvider({ currency: 'USD', behaviour }))), /currency/)
    assert.equal(seen.length, 0)
    assert.equal((await gens())[0]!.error, 'provider_error')
  })
})

describe('invalid output, errors and retries', { skip: skipDb }, () => {
  const bad = (output: unknown): FixtureBehaviour => (r) => ({ ...fixtureAnswer(r, 'EUR'), output, rawResponse: { text: 'RAW-ANSWER' } })
  for (const [name, output] of [
    ['not an object', 'a string'], ['null', null], ['an unknown key', { title: null, price: 10 }], ['a title that is a number', { title: 5 }],
    ['an over-long title', { title: 'x'.repeat(201) }], ['a float attribute', { attributes: { Weight: 1.5 } }],
  ] as const) {
    test(`invalid output (${name}) is a failed row with the code, the raw answer is kept and nothing is stored as a suggestion`, async () => {
      await photo(0)
      await request()
      await assert.rejects(run(runtime(fixture(bad(output)))), (e: unknown) => e instanceof NonRetryableError && /invalid_output/.test((e as Error).message))
      const [row] = await gens()
      assert.equal(row!.status, 'failed')
      assert.equal(row!.error, 'invalid_output')
      assert.equal(row!.validated_suggestions, null)
      assert.deepEqual(row!.raw_response, { text: 'RAW-ANSWER' })
      assert.equal(row!.cost_micros, '1250') // the call was made and is paid for
      assert.deepEqual(await consumed().then((c) => [c[0]!.outcome, c[0]!.code]), ['failed', 'invalid_output'])
      assert.deepEqual((await h.owner.query(`select kind, params from notifications`)).rows, [{ kind: 'ai_failed', params: { productId, revision: row!.id } }])
    })
  }
  test('an invalid result releases the key: a later valid generation for the same input can succeed', async () => {
    await photo(0)
    await request()
    await assert.rejects(run(runtime(fixture(bad({ title: 5 })))))
    await rawRequest()
    await run(runtime(fixture()))
    assert.deepEqual((await gens()).map((r) => r.status), ['failed', 'succeeded'])
  })
  test('a provider answer that is unserialisable or enormous is stored bounded; a missing cost is refused', async () => {
    await photo(0)
    await request()
    await run(runtime(fixture((r) => ({ ...fixtureAnswer(r, 'EUR'), rawResponse: { blob: 'x'.repeat(300_000) } }))))
    assert.deepEqual((await gens())[0]!.raw_response, { truncated: true, chars: 300_011 })
    await h.owner.query('delete from ai_generations')
    await rawRequest()
    await assert.rejects(run(runtime(fixture((r) => ({ ...fixtureAnswer(r, 'EUR'), costMicros: -1n })))), /cost/)
    assert.equal((await gens())[0]!.error, 'provider_error')
  })
  test('transient errors retry on the SAME row (claim released, code remembered) and the last attempt fails it with the code; calls are bounded by maxAttempts', async () => {
    await photo(0)
    await request()
    const { behaviour, seen } = counting(() => { throw new AiProviderError('rate_limited', 'slow down PROVIDER-SECRET-TEXT') })
    const ai = runtime(fixture(behaviour))
    for (const attempt of [1, 2, 3]) {
      await assert.rejects(run(ai, { attempt }), (e: unknown) => !(e instanceof NonRetryableError) && /rate_limited/.test((e as Error).message) && !/SECRET/.test((e as Error).message))
      const rows = await gens()
      assert.equal(rows.length, 1)
      assert.deepEqual([rows[0]!.status, rows[0]!.error, rows[0]!.claim_token, rows[0]!.attempts], ['pending', 'rate_limited', null, attempt])
      assert.equal((await consumed()).length, 0, 'the request stays open while retries remain')
    }
    await assert.rejects(run(ai, { attempt: 4 }), (e: unknown) => e instanceof NonRetryableError)
    const [row] = await gens()
    assert.deepEqual([row!.status, row!.error, row!.attempts], ['failed', 'rate_limited', 4])
    assert.deepEqual((await h.owner.query(`select kind from notifications`)).rows, [{ kind: 'ai_failed' }]) // only the FINAL failure notifies
    assert.equal(seen.length, 4)
    assert.deepEqual(await consumed().then((c) => [c[0]!.outcome, c[0]!.code]), ['failed', 'rate_limited'])
    assert.ok(!lines.join('').includes('SECRET'))
  })
  test('a transient error then a good answer: one row, succeeded on attempt 2', async () => {
    await photo(0)
    await request()
    let n = 0
    const ai = runtime(fixture((r) => { if (++n === 1) throw new AiProviderError('provider_timeout'); return fixtureAnswer(r, 'EUR') }))
    await assert.rejects(run(ai, { attempt: 1 }))
    await run(ai, { attempt: 2 })
    const rows = await gens()
    assert.equal(rows.length, 1)
    assert.deepEqual([rows[0]!.status, rows[0]!.attempts, rows[0]!.error], ['succeeded', 2, null])
  })
  test('an unexpected error type becomes provider_error; its message never reaches the row, the log or the thrown error', async () => {
    await photo(0)
    await request()
    const ai = runtime(fixture(() => { throw new Error(`boom with ${TITLE} and sk-secret-key-material`) }))
    await assert.rejects(run(ai, { attempt: 4 }), (e: unknown) => !/sk-secret|brass/.test((e as Error).message))
    const [row] = await gens()
    assert.equal(row!.error, 'provider_error')
    assert.ok(!JSON.stringify(row).includes('sk-secret') && !lines.join('').includes('sk-secret'))
  })
  test('a provider that never answers is cut off at the call deadline: `timeout`', async () => {
    await photo(0)
    await request()
    const ai = runtime(fixture(() => new Promise(() => undefined)), { callTimeoutMs: 60 })
    await assert.rejects(run(ai, { attempt: 4 }), /timeout/)
    assert.equal((await gens())[0]!.error, 'timeout')
  })
  test('shutdown during a call: the claim is released, the row stays pending, nothing is marked failed', async () => {
    await photo(0)
    await request()
    const stop = new AbortController()
    const ai = runtime(fixture(async (_r, { signal }) => { stop.abort(); await new Promise((resolve) => signal.addEventListener('abort', resolve)); throw new AiProviderError('timeout') }))
    await assert.rejects(run(ai, { abortSignal: stop.signal }), (e: unknown) => !(e instanceof NonRetryableError))
    const [row] = await gens()
    assert.deepEqual([row!.status, row!.claim_token, row!.error], ['pending', null, null])
    assert.equal((await consumed()).length, 0)
  })
  test('backoff: after two failures in a row a new request waits (re-scheduled, no row, no call, not consumed)', async () => {
    await photo(0)
    await request()
    for (let i = 0; i < 2; i++) {
      await h.owner.query(
        `insert into ai_generations (workspace_id, product_id, input_hash, provider, model, prompt_version, schema_version, status, error) values ($1, $2, $3, 'fixture', 'old', 'v', 1, 'failed', 'provider_error')`,
        [workspaceId, productId, randomUUID()],
      )
    }
    const { behaviour, seen } = counting()
    await run(runtime(fixture(behaviour)))
    assert.equal(seen.length, 0)
    assert.equal((await gens()).filter((r) => r.model === 'fixture-1').length, 0)
    assert.equal((await consumed()).length, 0)
    assert.ok((await jobs()).some((j) => j.due_in_s > 200), JSON.stringify(await jobs()))
  })
})

describe('images', { skip: skipDb }, () => {
  test('no ready photo: failed `images_unavailable` without a provider call', async () => {
    await photo(0, { state: 'pending' })
    await request()
    const { behaviour, seen } = counting()
    await assert.rejects(run(runtime(fixture(behaviour))), /images_unavailable/)
    assert.equal(seen.length, 0)
    assert.equal((await gens())[0]!.error, 'images_unavailable')
    assert.equal((await consumed())[0]!.code, 'images_unavailable')
  })
  test('a derivative that is missing or whose bytes do not match the stored hash is images_unavailable', async () => {
    for (const over of [{ missing: true }, { corrupt: true }]) {
      await h.owner.query('delete from ai_generations')
      await h.owner.query('delete from product_images')
      await photo(0, over)
      await rawRequest()
      const { behaviour, seen } = counting()
      await assert.rejects(run(runtime(fixture(behaviour))), /images_unavailable/)
      assert.equal(seen.length, 0)
    }
  })
  test('without storage no image can be read: images_unavailable', async () => {
    await photo(0)
    await request()
    const context = makeContext(h.appDb, { ai: runtime(fixture()), storage: null } as WorkerServices, { maxAttempts: 4 })
    await assert.rejects(aiGenerateSuggestions({ workspaceId, productId }, context), /images_unavailable/)
  })
})

describe('configuration and registry', () => {
  test('only `fixture` is registered; unset, empty, unknown and inherited names mean AI off', () => {
    assert.deepEqual([...REGISTERED_PROVIDERS], ['fixture'])
    assert.equal(resolveProvider('fixture', { currency: 'EUR' })?.id, 'fixture')
    for (const v of [undefined, '', 'openai', 'Fixture', 'fixture ', 'constructor', '__proto__', 'toString', 'hasOwnProperty']) assert.equal(resolveProvider(v, { currency: 'EUR' }), undefined, String(v))
  })
  test('AI_* variables: defaults, parsing, refusal of bad values without echoing them', () => {
    assert.deepEqual(readAiSettings({}), { provider: undefined, monthlyBudgetMicros: 0n, budgetCurrency: 'EUR' })
    assert.deepEqual(readAiSettings({ AI_PROVIDER: ' fixture ', AI_MONTHLY_BUDGET_MICROS: '5000000', AI_BUDGET_CURRENCY: 'USD' }), { provider: 'fixture', monthlyBudgetMicros: 5_000_000n, budgetCurrency: 'USD' })
    assert.equal(readAiSettings({ AI_PROVIDER: 'who-knows' }).provider, 'who-knows') // unknown is not an error: the registry says off
    for (const env of [{ AI_MONTHLY_BUDGET_MICROS: '-1' }, { AI_MONTHLY_BUDGET_MICROS: '1.5' }, { AI_MONTHLY_BUDGET_MICROS: '9999999999999' }, { AI_MONTHLY_BUDGET_MICROS: 'abc' }, { AI_BUDGET_CURRENCY: 'eur' }, { AI_BUDGET_CURRENCY: 'EURO' }]) {
      assert.throws(() => readAiSettings(env), (e: unknown) => e instanceof ConfigError && !Object.values(env).some((v) => (e as Error).message.includes(v)))
    }
    assert.equal(readAiSettings({ AI_MONTHLY_BUDGET_MICROS: '1000000000000' }).monthlyBudgetMicros, 1_000_000_000_000n)
  })
  test('the fixture never invents: unknown fields are null, keywords come from the title only, a missing title gives none', () => {
    const request: AiRequest = { promptVersion: 'p', schemaVersion: 1, system: 's', user: 'Photos: 1.\n<seller_title>\n(none)\n</seller_title>', images: [] }
    const a = fixtureAnswer(request, 'EUR')
    assert.deepEqual([a.output, a.costMicros], [{ ...(a.output as object), title: null, keywords: null }, 1000n])
    assert.ok(strictSuggestionPayloadSchema.safeParse(a.output).success)
  })
})

describe('through the real queue', { skip: skipDb }, () => {
  test('a request enqueued by the web side is served by the worker: row succeeded, request consumed, ledger succeeded', async () => {
    await photo(0)
    await request()
    const settings = readSettings({
      DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '1', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0',
      AI_PROVIDER: 'fixture', AI_MONTHLY_BUDGET_MICROS: '10000000', AI_BUDGET_CURRENCY: 'EUR',
    })
    const queued: string[] = []
    running = await startWorker({ settings, version: 'test', services: { storage }, log: (l) => queued.push(l) })
    const row = await until('the generation', async () => (await gens()).find((r) => r.status === 'succeeded'), 30_000)
    assert.equal(row.provider, 'fixture')
    const ledger = await until('the ledger', async () => {
      const r = (await h.owner.query(`select queue_job_id, status, queue_name from job_records where job_type = 'ai.generate_suggestions'`)).rows[0]
      return r?.status === 'succeeded' ? r : undefined
    })
    assert.equal(ledger.queue_name, 'ai:generate')
    assert.equal((await ledgerRow(h.owner, ledger.queue_job_id))?.status, 'succeeded')
    assert.equal((await consumed())[0]!.outcome, 'generated')
    assert.ok(queued.some((l) => l.includes('AI provider "fixture" is active')))
  })
})
