// Mutation-testing additions (task C10): secret-key detection, redaction depth and shape, the audit envelope and paging.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AUDIT_MAX_PAGE_SIZE, isSecretKey, listAudit, recordAudit, REDACTED, redactChange } from '../src/index.ts'
import { allowSeveralWorkspaces, newUser, newWorkspace, openDb, resetTables, restoreSingleWorkspace } from './helpers.ts'

describe('isSecretKey', () => {
  it.each([
    'password', 'Password', 'passwd', 'secret', 'secrets', 'credential', 'credentials', 'authorization', 'cookie', 'cookies', 'db_password', 'clientSecret', 'my-secret-value',
    'apiKey', 'api_key', 'api-key', 'API KEY', 'privateKey', 'private_key', 'accessToken', 'refreshToken', 'idToken', 'bearerToken', 'authToken', 'sessionToken', 'clientToken',
    'access_token', 'auth secret', 'api.secret', 'xApiKeyHeader',
  ])('masks %s', (key) => expect(isSecretKey(key)).toBe(true))
  it.each([
    'token', 'tokens', 'tokensUsed', 'inputTokens', 'Token', 'Passenger count', 'key', 'apiary', 'private', 'api', 'access', 'keyApi', 'keyPrivate', 'title', 'colour', '', 'a', 'tokenAccess',
    'publicKey', 'monkey', 'secretary', 'cookiejar', 'api version', 'private data', 'access level', 'session id', 'a api', 'x private',
  ])('keeps %j', (key) => expect(isSecretKey(key)).toBe(false))
  it('looks at the last pair of words too', () => {
    expect(isSecretKey('x api key')).toBe(true)
    expect(isSecretKey('a b private key')).toBe(true)
    expect(isSecretKey('a b c session token')).toBe(true)
    expect(isSecretKey('a b c session')).toBe(false)
  })
})

describe('redactChange', () => {
  it('passes primitives through and makes bigint, date and non-finite numbers JSON safe', () => {
    expect(redactChange(null)).toBeNull()
    expect(redactChange('x')).toBe('x')
    expect(redactChange(false)).toBe(false)
    expect(redactChange(5)).toBe(5)
    expect(redactChange(Number.NaN)).toBeNull()
    expect(redactChange(Number.POSITIVE_INFINITY)).toBeNull()
    expect(redactChange(12345678901234567890n)).toBe('12345678901234567890')
    expect(redactChange(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z')
    expect(redactChange(undefined)).toBeNull()
    expect(redactChange(Symbol('x'))).toBeNull()
    expect(redactChange(() => 1)).toBeNull()
  })
  it('drops undefined keys, masks secret keys at any depth and keeps the rest', () => {
    expect(redactChange({ a: 1, b: undefined, password: 'p', nested: { token: 't', apiKey: 'k', list: [{ secret: 's', ok: 1 }] } })).toEqual({
      a: 1, password: REDACTED, nested: { token: 't', apiKey: REDACTED, list: [{ secret: REDACTED, ok: 1 }] },
    })
    expect(REDACTED).toBe('[redacted]')
  })
  it('truncates beyond eight levels, for objects and arrays alike', () => {
    const deep = (n: number, leaf: unknown): unknown => Array.from({ length: n }).reduce((acc: unknown) => ({ k: acc }), leaf)
    const at8 = deep(8, 'leaf') as Record<string, unknown>
    let cur: unknown = redactChange(at8)
    for (let i = 0; i < 8; i++) cur = (cur as Record<string, unknown>).k
    expect(cur).toBe('leaf')
    let cur9: unknown = redactChange(deep(9, 'leaf'))
    for (let i = 0; i < 8; i++) cur9 = (cur9 as Record<string, unknown>).k
    expect(cur9).toBe('[truncated]')
    const arrays = (n: number): unknown => Array.from({ length: n }).reduce((acc: unknown) => [acc], 'leaf')
    let a: unknown = redactChange(arrays(8))
    for (let i = 0; i < 8; i++) a = (a as unknown[])[0]
    expect(a).toBe('leaf')
    let b: unknown = redactChange(arrays(9))
    for (let i = 0; i < 8; i++) b = (b as unknown[])[0]
    expect(b).toBe('[truncated]')
    expect(redactChange('x', 8)).toBe('x')
    expect(redactChange({ a: 1 }, 8)).toBe('[truncated]')
    expect(redactChange({ a: 1 }, 7)).toEqual({ a: 1 })
  })
})

describe('recordAudit and listAudit', () => {
  const { db, pool, close } = openDb()
  beforeAll(() => allowSeveralWorkspaces(pool))
  afterAll(async () => {
    await resetTables(pool)
    await restoreSingleWorkspace(pool)
    await close()
  })
  beforeEach(() => resetTables(pool))
  const T = '11111111-1111-4111-8111-111111111111'
  const rows = async () => (await pool.query('select actor_type, actor_user_id, action, target_type, target_id, change, correlation_id from audit_logs order by occurred_at, id')).rows

  it('stores the actor, target, redacted change, source envelope and correlation id', async () => {
    const ws = await newWorkspace(db)
    const user = await newUser(db)
    await recordAudit(db, { workspaceId: ws.id, actor: { type: 'user', userId: user.id }, action: 'a.one', targetType: 'product', targetId: T, change: { x: 1, password: 'p' }, source: 'ui', correlationId: 'corr-1' })
    await recordAudit(db, { workspaceId: ws.id, actor: { type: 'system' }, action: 'a.two', targetType: 'product', targetId: T, change: { y: 2 } })
    await recordAudit(db, { workspaceId: ws.id, actor: { type: 'worker' }, action: 'a.three', targetType: 'product', targetId: T, change: null, source: 'telegram' })
    await recordAudit(db, { workspaceId: ws.id, actor: { type: 'worker' }, action: 'a.four', targetType: 'product', targetId: T, change: 5 })
    expect(await rows()).toEqual([
      { actor_type: 'user', actor_user_id: user.id, action: 'a.one', target_type: 'product', target_id: T, change: { x: 1, password: REDACTED, source: 'ui' }, correlation_id: 'corr-1' },
      { actor_type: 'system', actor_user_id: null, action: 'a.two', target_type: 'product', target_id: T, change: { y: 2 }, correlation_id: null },
      { actor_type: 'worker', actor_user_id: null, action: 'a.three', target_type: 'product', target_id: T, change: { source: 'telegram' }, correlation_id: null },
      { actor_type: 'worker', actor_user_id: null, action: 'a.four', target_type: 'product', target_id: T, change: 5, correlation_id: null },
    ])
  })

  it('lists newest first, scoped by workspace and target, with the actor name, a total and clamped paging', async () => {
    const ws = await newWorkspace(db)
    const other = await newWorkspace(db)
    const user = await newUser(db)
    for (let i = 1; i <= 5; i++) {
      await recordAudit(db, { workspaceId: ws.id, actor: i === 5 ? { type: 'user', userId: user.id } : { type: 'system' }, action: `e.${i}`, targetType: 'product', targetId: T, change: { i, token: 't', secret: 's' } })
    }
    await recordAudit(db, { workspaceId: other.id, actor: { type: 'system' }, action: 'other.ws', targetType: 'product', targetId: T, change: {} })
    await recordAudit(db, { workspaceId: ws.id, actor: { type: 'system' }, action: 'other.type', targetType: 'listing', targetId: T, change: {} })
    await recordAudit(db, { workspaceId: ws.id, actor: { type: 'system' }, action: 'other.id', targetType: 'product', targetId: '22222222-2222-4222-8222-222222222222', change: {} })
    const q = (page: number, pageSize: number) => listAudit(db, { workspaceId: ws.id, targetType: 'product', targetId: T, page, pageSize })
    const first = await q(1, 2)
    expect(first.total).toBe(5)
    expect(first.items.map((e) => e.action)).toEqual(['e.5', 'e.4'])
    expect(first.items[0]).toMatchObject({ actorType: 'user', actorUserId: user.id, actorName: 'Owner', correlationId: null })
    expect(first.items[0]!.change).toEqual({ i: 5, token: 't', secret: REDACTED })
    expect(first.items[1]).toMatchObject({ actorType: 'system', actorUserId: null, actorName: null })
    expect(Object.keys(first.items[0]!).sort()).toEqual(['action', 'actorName', 'actorType', 'actorUserId', 'change', 'correlationId', 'id', 'occurredAt'])
    expect((await q(2, 2)).items.map((e) => e.action)).toEqual(['e.3', 'e.2'])
    expect((await q(3, 2)).items.map((e) => e.action)).toEqual(['e.1'])
    expect((await q(4, 2)).items).toEqual([])
    expect((await q(0, 2)).items.map((e) => e.action)).toEqual(['e.5', 'e.4']) // page below 1 is page 1
    expect((await q(-3, 2)).items).toHaveLength(2)
    expect((await q(1.9, 2.9)).items.map((e) => e.action)).toEqual(['e.5', 'e.4']) // fractions round down
    expect((await q(1, 0)).items).toHaveLength(1) // page size below 1 is 1
    expect((await q(1, -4)).items).toHaveLength(1)
    expect((await q(1, 1000)).items).toHaveLength(5)
    expect(AUDIT_MAX_PAGE_SIZE).toBe(100)
    const none = await listAudit(db, { workspaceId: ws.id, targetType: 'product', targetId: '33333333-3333-4333-8333-333333333333', page: 1, pageSize: 10 })
    expect(none).toEqual({ items: [], total: 0 })
  })

  it('caps the page size at AUDIT_MAX_PAGE_SIZE', async () => {
    const ws = await newWorkspace(db)
    await pool.query(
      `insert into audit_logs (workspace_id, actor_type, action, target_type, target_id, change, occurred_at)
       select $1, 'system', 'bulk', 'product', $2, '{}'::jsonb, now() + (g || ' seconds')::interval from generate_series(1, 105) g`,
      [ws.id, T],
    )
    const r = await listAudit(db, { workspaceId: ws.id, targetType: 'product', targetId: T, page: 1, pageSize: 500 })
    expect(r.items).toHaveLength(AUDIT_MAX_PAGE_SIZE)
    expect(r.total).toBe(105)
    expect((await listAudit(db, { workspaceId: ws.id, targetType: 'product', targetId: T, page: 2, pageSize: 500 })).items).toHaveLength(5)
  })
})
