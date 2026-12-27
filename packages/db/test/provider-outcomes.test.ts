// Task E04a on real PostgreSQL: the persistent record of what a provider adapter already applied (`provider_outcomes`).
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { dbFromPool, createProviderOutcomeStore, PROVIDER_OUTCOME_RETENTION_DAYS, type Db } from '../src/index.ts'
import { testAppRoleUrl, truncateAllPublicTables } from '../src/testing.ts'
import { expectDbError, newAccount, newWorkspace, openDb, PG } from './helpers.ts'

const owner = openDb()
const app = new Pool({ connectionString: testAppRoleUrl(process.env.DATABASE_URL!), max: 4 })
const appDb: Db = dbFromPool(app)
const { db, pool } = owner

type Recorded = { fingerprint: string; id: string }
const parse = (v: unknown): Recorded | undefined =>
  typeof v === 'object' && v !== null && typeof (v as Recorded).fingerprint === 'string' && typeof (v as Recorded).id === 'string' ? (v as Recorded) : undefined

beforeEach(() => truncateAllPublicTables(pool))
afterAll(async () => {
  await app.end()
  await owner.close()
})

async function account() {
  const ws = await newWorkspace(db)
  return { ws, acc: await newAccount(db, ws.id) }
}

describe('provider outcome store', () => {
  it('round-trips a value through the least-privilege role, survives a new store object (a restart), and overwrites on the same key', async () => {
    const { acc } = await account()
    await createProviderOutcomeStore(appDb, 'outcome', parse).set(acc.id, 'create k1', { fingerprint: 'f1', id: '10' })
    const afterRestart = createProviderOutcomeStore(appDb, 'outcome', parse)
    expect(await afterRestart.get(acc.id, 'create k1')).toEqual({ fingerprint: 'f1', id: '10' })
    await afterRestart.set(acc.id, 'create k1', { fingerprint: 'f2', id: '11' })
    expect(await afterRestart.get(acc.id, 'create k1')).toEqual({ fingerprint: 'f2', id: '11' })
    expect(await afterRestart.get(acc.id, 'create other')).toBeUndefined()
  })

  it('keeps the two kinds and two accounts apart, and takes the workspace from the account', async () => {
    const a = await account()
    const b = await newAccount(db, a.ws.id)
    const outcome = createProviderOutcomeStore(appDb, 'outcome', parse)
    const pending = createProviderOutcomeStore(appDb, 'pending_create', parse)
    await outcome.set(a.acc.id, 'k', { fingerprint: 'f', id: '1' })
    expect(await pending.get(a.acc.id, 'k')).toBeUndefined()
    expect(await outcome.get(b.id, 'k')).toBeUndefined()
    const { rows } = await pool.query('select workspace_id from provider_outcomes')
    expect(rows).toEqual([{ workspace_id: a.ws.id }])
  })

  it('writes nothing for an unknown or malformed account id, and reads nothing', async () => {
    await account()
    const store = createProviderOutcomeStore(appDb, 'outcome', parse)
    await store.set(randomUUID(), 'k', { fingerprint: 'f', id: '1' })
    await store.set('not-a-uuid', 'k', { fingerprint: 'f', id: '1' })
    expect((await pool.query('select 1 from provider_outcomes')).rowCount).toBe(0)
    expect(await store.get('not-a-uuid', 'k')).toBeUndefined()
  })

  it('treats a row that no longer has the expected shape as absent', async () => {
    const { acc } = await account()
    await createProviderOutcomeStore(appDb, 'outcome', (v) => v as never).set(acc.id, 'k', { unexpected: true } as never)
    expect(await createProviderOutcomeStore(appDb, 'outcome', parse).get(acc.id, 'k')).toBeUndefined()
  })

  // A row written `days` ago. The trigger only fires on UPDATE, so inserting with an explicit updated_at needs no trigger switch (a switch left off by a failed test
  // would leak into every later file).
  const old = (ws: string, acc: string, key: string, days: number) =>
    pool.query(`insert into provider_outcomes (workspace_id, account_id, kind, key, value, updated_at) values ($1, $2, 'outcome', $3, '{"fingerprint":"f","id":"1"}'::jsonb, now() - make_interval(days => $4))`, [ws, acc, key, days])

  it('does not return a row older than the retention window, and deletes it on the next write for that account', async () => {
    const { ws, acc } = await account()
    const store = createProviderOutcomeStore(appDb, 'outcome', parse)
    await old(ws.id, acc.id, 'old', PROVIDER_OUTCOME_RETENTION_DAYS + 1)
    await old(ws.id, acc.id, 'edge', PROVIDER_OUTCOME_RETENTION_DAYS - 1)
    expect(await store.get(acc.id, 'old')).toBeUndefined()
    expect(await store.get(acc.id, 'edge')).toEqual({ fingerprint: 'f', id: '1' })
    await store.set(acc.id, 'fresh', { fingerprint: 'f', id: '2' })
    expect((await pool.query('select key from provider_outcomes order by key')).rows).toEqual([{ key: 'edge' }, { key: 'fresh' }])
  })

  it("a write for one account never deletes another account's expired rows", async () => {
    const ws = await newWorkspace(db)
    const a = await newAccount(db, ws.id)
    const b = await newAccount(db, ws.id)
    await old(ws.id, b.id, 'b-old', PROVIDER_OUTCOME_RETENTION_DAYS + 5)
    await createProviderOutcomeStore(appDb, 'outcome', parse).set(a.id, 'a-new', { fingerprint: 'f', id: '3' })
    expect((await pool.query(`select key from provider_outcomes where account_id = $1`, [b.id])).rows).toEqual([{ key: 'b-old' }])
  })

  it('writing the same key again renews it (the updated_at trigger), so an active key does not expire', async () => {
    const { ws, acc } = await account()
    const store = createProviderOutcomeStore(appDb, 'outcome', parse)
    await old(ws.id, acc.id, 'k', PROVIDER_OUTCOME_RETENTION_DAYS - 1)
    await store.set(acc.id, 'k', { fingerprint: 'f', id: '9' })
    const age = (await pool.query(`select extract(epoch from now() - updated_at) as seconds from provider_outcomes where key = 'k'`)).rows[0]
    expect(Number(age.seconds)).toBeLessThan(60)
    expect(await store.get(acc.id, 'k')).toEqual({ fingerprint: 'f', id: '9' })
  })

  it('a database failure is not hidden: get and set reject (the adapter relies on that: reads propagate, writes are swallowed there)', async () => {
    const { acc } = await account()
    const broken = dbFromPool(new Pool({ connectionString: 'postgres://nobody:none@127.0.0.1:1/none', max: 1, connectionTimeoutMillis: 500 }))
    const store = createProviderOutcomeStore(broken, 'outcome', parse)
    await expect(store.get(acc.id, 'k')).rejects.toBeTruthy()
    await expect(store.set(acc.id, 'k', { fingerprint: 'f', id: '1' })).rejects.toBeTruthy()
  })

  it('refuses an invalid kind, an empty or oversized key, a non-object value and an unknown account', async () => {
    const { ws, acc } = await account()
    const row = { workspace_id: ws.id, account_id: acc.id, kind: 'outcome', key: 'k', value: '{}' }
    const insert = (over: Partial<typeof row>) => {
      const r = { ...row, ...over }
      return pool.query('insert into provider_outcomes (workspace_id, account_id, kind, key, value) values ($1, $2, $3, $4, $5::jsonb)', [r.workspace_id, r.account_id, r.kind, r.key, r.value])
    }
    await expectDbError(insert({ kind: 'other' }), { code: PG.check, constraint: 'provider_outcomes_kind_valid' })
    await expectDbError(insert({ key: '' }), { code: PG.check, constraint: 'provider_outcomes_key_bounded' })
    await expectDbError(insert({ key: 'x'.repeat(601) }), { code: PG.check, constraint: 'provider_outcomes_key_bounded' })
    await expectDbError(insert({ value: '[]' }), { code: PG.check, constraint: 'provider_outcomes_value_is_object' })
    await expectDbError(insert({ account_id: randomUUID() }), { code: PG.fk, constraint: 'provider_outcomes_account_id_marketplace_accounts_id_fk' })
    await insert({})
    await expectDbError(insert({}), { code: PG.unique, constraint: 'provider_outcomes_key_unique' })
  })
})
