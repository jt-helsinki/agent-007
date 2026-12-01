// Boundary tests for the M01 contract modules (task M02, mutation baseline): regex anchors, length limits, redaction rules, messages.
import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import {
  accountContextSchema, adapterError, assertAdapterContract, AdapterRegistry, authStartSchema, beginAuthInputSchema, callOperation, checkAdapterContract,
  completeAuthInputSchema, ContractViolation, credentialRefSchema, cursorSchema, HEALTH_CHECK_STATUSES, idempotencyKeySchema, isAdapterOperation, isoTimestampSchema,
  machineCodeSchema, orderSchema, redactText, RegistryError, remoteIdSchema, scopeNameSchema, authGrantSchema, remoteListingSchema,
} from '../src/index.ts'
import { exampleAdapter, manifest, order, remoteListing } from './fixtures.ts'

const ok = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success
/** A regex-guarded string schema: accepts `good`, refuses junk before, after and inside. */
function anchored(schema: z.ZodType, good: string, junk = ' ') {
  expect(ok(schema, good), `accepts ${good}`).toBe(true)
  expect(ok(schema, `${junk}${good}`), 'junk before').toBe(false)
  expect(ok(schema, `${good}${junk}`), 'junk after').toBe(false)
  expect(ok(schema, `${good.slice(0, 3)}${junk}${good.slice(3)}`), 'junk inside').toBe(false)
}
const state = 'state-0123456789abcdef'
const verifier = 'v'.repeat(43)

describe('auth schemas', () => {
  const begin = (over: object) => beginAuthInputSchema.safeParse({ redirectUri: 'https://app.example.test/cb', state, ...over }).success
  it('accepts http and https redirect URIs only, anchored', () => {
    expect(begin({ redirectUri: 'http://app.example.test/cb' })).toBe(true)
    for (const bad of ['ftp://app.example.test/cb', 'javascript:alert(1)', 'xhttps://app.example.test', 'httpsx://app.example.test']) expect(begin({ redirectUri: bad }), bad).toBe(false)
    expect(begin({ redirectUri: `https://a.test/${'x'.repeat(1980)}` })).toBe(true)
    expect(begin({ redirectUri: `https://a.test/${'x'.repeat(2000)}` })).toBe(false)
  })
  it('state: anchored, 16 to 200 characters', () => {
    anchored(beginAuthInputSchema.shape.state, state, '!')
    expect(begin({ state: 'a'.repeat(15) })).toBe(false)
    expect(begin({ state: 'a'.repeat(16) })).toBe(true)
    expect(begin({ state: 'a'.repeat(200) })).toBe(true)
    expect(begin({ state: 'a'.repeat(201) })).toBe(false)
  })
  it('code challenge: anchored, 43 to 128 characters, optional', () => {
    anchored(beginAuthInputSchema.shape.codeChallenge, verifier, '!')
    expect(begin({ codeChallenge: 'a'.repeat(42) })).toBe(false)
    expect(begin({ codeChallenge: 'a'.repeat(128) })).toBe(true)
    expect(begin({ codeChallenge: 'a'.repeat(129) })).toBe(false)
    expect(begin({})).toBe(true)
  })
  it('scopes: at most 50', () => {
    expect(begin({ scopes: Array.from({ length: 50 }, (_, i) => `s${i}`) })).toBe(true)
    expect(begin({ scopes: Array.from({ length: 51 }, (_, i) => `s${i}`) })).toBe(false)
  })
  it('the authorisation URL and the completion input are as strict', () => {
    expect(ok(authStartSchema, { authorizationUrl: 'https://a.test/x', state })).toBe(true)
    expect(ok(authStartSchema, { authorizationUrl: 'ftp://a.test/x', state })).toBe(false)
    expect(ok(authStartSchema, { authorizationUrl: 'xhttps://a.test/x', state })).toBe(false)
    expect(ok(authStartSchema, { authorizationUrl: 'https://a.test/x', state: 'short' })).toBe(false)
    const complete = (over: object) => completeAuthInputSchema.safeParse({ code: 'c', state, redirectUri: 'https://a.test/cb', ...over }).success
    expect(complete({})).toBe(true)
    expect(complete({ redirectUri: 'ftp://a.test' })).toBe(false)
    expect(complete({ redirectUri: 'xhttps://a.test' })).toBe(false)
    expect(complete({ redirectUri: 'https://a.test/' + 'x'.repeat(2000) })).toBe(false)
    anchored(completeAuthInputSchema.shape.state, state, '!')
    anchored(completeAuthInputSchema.shape.codeVerifier, verifier, '!')
    expect(complete({ codeVerifier: 'a'.repeat(42) })).toBe(false)
    expect(complete({ codeVerifier: 'a'.repeat(128) })).toBe(true)
    expect(complete({ codeVerifier: 'a'.repeat(129) })).toBe(false)
  })
  it('a grant region is anchored; health statuses exclude unknown', () => {
    const grant = { credentialRef: 'vault:a', externalAccountId: 'a', region: 'EU', grantedScopes: [], accessExpiresAt: null }
    expect(ok(authGrantSchema, grant)).toBe(true)
    expect(ok(authGrantSchema, { ...grant, region: ' EU' })).toBe(false)
    expect(ok(authGrantSchema, { ...grant, region: 'EU ' })).toBe(false)
    expect(ok(authGrantSchema, { ...grant, region: 'E'.repeat(41) })).toBe(false)
    expect(HEALTH_CHECK_STATUSES).toEqual(['healthy', 'degraded', 'failing', 'reauth_required'])
  })
})

describe('common schemas', () => {
  it('remote ids, cursors, scope names, keys and codes are anchored printable ASCII', () => {
    anchored(remoteIdSchema, 'abc-123')
    anchored(cursorSchema, 'abc-123')
    anchored(scopeNameSchema, 'listings.write')
    anchored(idempotencyKeySchema, 'key-12345678')
    anchored(machineCodeSchema, 'some_code', '-')
    expect(ok(machineCodeSchema, 'Some_code')).toBe(false)
    expect(ok(machineCodeSchema, `a${'b'.repeat(63)}`)).toBe(true)
    expect(ok(machineCodeSchema, `a${'b'.repeat(64)}`)).toBe(false)
    expect(ok(idempotencyKeySchema, 'a'.repeat(7))).toBe(false)
    expect(ok(idempotencyKeySchema, 'a'.repeat(8))).toBe(true)
    expect(ok(remoteIdSchema, 'a'.repeat(200))).toBe(true)
    expect(ok(remoteIdSchema, 'a'.repeat(201))).toBe(false)
    expect(ok(remoteIdSchema, '')).toBe(false)
  })
  it('credential references and account fields refuse anything secret-shaped', () => {
    anchored(credentialRefSchema, 'vault:acct-1')
    expect(ok(credentialRefSchema, '')).toBe(false)
    expect(ok(credentialRefSchema, `a${'b'.repeat(199)}`)).toBe(true)
    expect(ok(credentialRefSchema, `a${'b'.repeat(200)}`)).toBe(false)
    const ctx = { accountId: '11111111-1111-4111-8111-111111111111', scope: { providerKey: 'example', externalAccountId: 'a', region: 'EU', environment: 'mock', credentialRef: null, grantedScopes: [] }, requestId: 'job:1' }
    expect(ok(accountContextSchema, ctx)).toBe(true)
    for (const requestId of [' job', 'job ', 'j ob', '', 'a'.repeat(101)]) expect(ok(accountContextSchema, { ...ctx, requestId }), requestId).toBe(false)
    for (const region of [' EU', 'EU ', 'E U', '', 'E'.repeat(41)]) expect(ok(accountContextSchema, { ...ctx, scope: { ...ctx.scope, region } }), region).toBe(false)
    expect(ok(accountContextSchema, { ...ctx, scope: { ...ctx.scope, region: null } })).toBe(true)
  })
  it('timestamps need an offset or Z; offsets are allowed', () => {
    expect(ok(isoTimestampSchema, '2026-01-15T10:00:00.000Z')).toBe(true)
    expect(ok(isoTimestampSchema, '2026-01-15T10:00:00+02:00')).toBe(true)
    expect(ok(isoTimestampSchema, '2026-01-15T10:00:00')).toBe(false)
  })
  it('listing urls are http(s), orders need distinct lines and a paid time', () => {
    const l = remoteListing()
    expect(ok(remoteListingSchema, { ...l, url: 'ftp://a.test/x' })).toBe(false)
    expect(ok(remoteListingSchema, { ...l, url: 'xhttps://a.test/x' })).toBe(false)
    expect(ok(remoteListingSchema, { ...l, url: null })).toBe(true)
    const o = order()
    const dup = orderSchema.safeParse({ ...o, lines: [o.lines[0], o.lines[0]] })
    expect(!dup.success && dup.error.issues[0]?.message).toBe('line ids must be unique within an order')
    expect(!dup.success && dup.error.issues[0]?.path).toEqual(['lines'])
    const unpaid = orderSchema.safeParse({ ...o, payment: 'paid', paidAt: null })
    expect(!unpaid.success && unpaid.error.issues[0]?.message).toBe('a paid order needs paidAt')
    expect(!unpaid.success && unpaid.error.issues[0]?.path).toEqual(['paidAt'])
    expect(ok(orderSchema, { ...o, payment: 'pending', paidAt: null })).toBe(true)
    expect(ok(orderSchema, { ...o, payment: 'failed', paidAt: null })).toBe(true)
    expect(ok(orderSchema, { ...o, payment: 'refunded', paidAt: null })).toBe(false)
  })
  it('isAdapterOperation accepts operation names only', () => {
    expect(isAdapterOperation('listing.create')).toBe(true)
    for (const v of ['listing.nope', '', 5, null, undefined, {}]) expect(isAdapterOperation(v)).toBe(false)
  })
})

describe('redaction rules', () => {
  const cases: [string, string, string][] = [
    ['key=value', 'access_token=abc123 ok', 'access_token=[redacted] ok'],
    ['key: value', 'refresh_token: abc123 ok', 'refresh_token=[redacted] ok'],
    ['quoted', 'password="a b c" ok', 'password=[redacted] ok'],
    ['single quoted', "client_secret='a b' ok", 'client_secret=[redacted] ok'],
    ['json style', '{"token":"abc"} ok', '{"token=[redacted]} ok'],
    ['api key', 'api-key=abc and apikey=def and api_key=ghi', 'api-key=[redacted] and apikey=[redacted] and api_key=[redacted]'],
    ['signature', 'signature=abc', 'signature=[redacted]'],
    ['authorization scheme', 'authorization: Bearer abcdefgh', 'authorization=[redacted]'],
    ['bearer', 'sent Bearer abcdefghij now', 'sent Bearer [redacted] now'],
    ['basic', 'sent Basic dXNlcjpwYXNz now', 'sent Basic [redacted] now'],
    ['digest', 'sent Digest abcdefgh now', 'sent Digest [redacted] now'],
    ['short bearer stays', 'Bearer abc', 'Bearer abc'],
    ['jwt', 'got eyJhbGciOi.eyJzdWIiOiIx.c2ln here', 'got [token] here'],
    ['jwt without signature', 'got eyJhbGciOi.eyJzdWIiOiIx here', 'got [token] here'],
    ['url user info', 'see https://user:pass@host.test/x', 'see https://[redacted]@host.test/x'],
    ['url query', 'see https://host.test/x?code=1&state=2 done', 'see https://host.test/x?[redacted] done'],
    ['url fragment', 'see http://host.test/x#access=1 done', 'see http://host.test/x?[redacted] done'],
    ['email', 'mail jane.doe+x@mail.example.org now', 'mail [email] now'],
    ['email with subdomains', 'mail a@b.c.d.example now', 'mail [email] now'],
    ['digits', 'order 12345678 shipped', 'order [number] shipped'],
    ['seven digits stay', 'order 1234567 shipped', 'order 1234567 shipped'],
    ['grouped digits', 'card 1234 5678 9012 3456', 'card [number]'],
    ['dashed digits', 'phone 123-4567-890', 'phone [number]'],
    ['sk prefix', 'key sk_abcdefghijkl end', 'key [token] end'],
    ['sk dash', 'key sk-abcdefghijkl end', 'key [token] end'],
    ['sk plain', 'key skabcdefghijkl end', 'key [token] end'],
    ['slack', 'key xoxb-abcdefghijkl end', 'key [token] end'],
    ['aws', 'key AKIAABCDEFGHIJKLMNOP end', 'key [token] end'],
    ['github', 'key ghp_abcdefghijkl end', 'key [token] end'],
    ['opaque run', 'id abcd1234efgh5678ijkl9012mnop end', 'id [token] end'],
    ['letters only stays', `id ${'a'.repeat(30)} end`, `id ${'a'.repeat(30)} end`],
    ['control characters', 'a\u0001\u0002b\u007fc', 'a b c'],
    ['whitespace', '  a    b\t\tc  ', 'a b c'],
  ]
  for (const [name, input, expected] of cases) it(name, () => expect(redactText(input)).toBe(expected))
  it('is idempotent on every case, including key=value text that ends in punctuation', () => {
    // An already masked value (`token=[redacted]`) is kept as is: a second pass must not take the closing brace as part of the value.
    for (const [name, input] of cases) expect(redactText(redactText(input)), name).toBe(redactText(input))
    expect(redactText('{"token":"abc"}')).toBe('{"token=[redacted]}')
    expect(redactText(redactText('{"token":"abc"}'))).toBe('{"token=[redacted]}')
  })
  it('bounds the length exactly', () => {
    expect(redactText('a'.repeat(300))).toBe('a'.repeat(300))
    expect(redactText('a'.repeat(301))).toBe(`${'a'.repeat(299)}…`)
    expect(redactText('abcdef', 5)).toBe('abcd…')
    expect(redactText('abcde', 5)).toBe('abcde')
  })
})

describe('contract check and registry texts', () => {
  it('ContractViolation lists every problem and is named', () => {
    const e = new ContractViolation(['a', 'b'])
    expect(e.name).toBe('ContractViolation')
    expect(e.message).toBe('adapter contract violated (2): a; b')
    expect(e.problems).toEqual(['a', 'b'])
  })
  it('names the manifest path or $ and the exact problem text', async () => {
    const bad = exampleAdapter({}, { ...manifest(), operations: ['listing.get'] })
    expect((await checkAdapterContract(bad))[0]).toBe('manifest operations: auth.health is mandatory (connection health)')
    const root = await checkAdapterContract({ manifest: 5 } as never)
    expect(root.some((p) => p.startsWith('manifest $: ') || p.startsWith('manifest '))).toBe(true)
  })
  it('reports a declared method as exact text and passes with a clean adapter', async () => {
    expect(await checkAdapterContract(exampleAdapter({ getOrder: undefined }))).toEqual(['orders.get is declared but getOrder is not implemented'])
    await expect(assertAdapterContract(exampleAdapter())).resolves.toBeUndefined()
  })
  it('an undeclared operation that is not refused is reported by name', async () => {
    const sneaky = exampleAdapter({}, { ...manifest(), operations: manifest().operations.filter((o) => o !== 'listing.get') })
    // the gate itself refuses the undeclared operation, so only the declared-versus-implemented problem remains
    expect(await checkAdapterContract(sneaky)).toEqual(['getListing is implemented but listing.get is not declared'])
  })
  it('the registry explains what it refused', () => {
    const registry = new AdapterRegistry()
    const refuse = (adapter: never) => {
      try {
        registry.register(adapter)
      } catch (e) {
        return e as RegistryError
      }
      throw new Error('expected a refusal')
    }
    const invalid = refuse(exampleAdapter({}, { ...manifest(), operations: ['listing.get'] }) as never)
    expect([invalid.name, invalid.code]).toEqual(['RegistryError', 'invalid_manifest'])
    expect(invalid.message).toMatch(/^adapter manifest is invalid: operations auth\.health is mandatory/)
    expect(refuse({ manifest: { ...manifest(), key: 5 } } as never).message).toMatch(/^adapter manifest is invalid: key /)
    expect(refuse({ manifest: 5 } as never).message).toMatch(/^adapter manifest is invalid: \$ /)
    registry.register(exampleAdapter())
    expect(refuse(exampleAdapter() as never).message).toBe('an adapter with key "example" is already registered')
    const mismatch = refuse(exampleAdapter({ getOrder: undefined }, { ...manifest(), key: 'other_one' }) as never)
    expect(mismatch.message).toBe('adapter "other_one": operation orders.get is declared but not implemented')
    expect(refuse({ ...exampleAdapter({}, { ...manifest(), key: 'third_one', operations: ['auth.health'], orders: { ...manifest().orders, polling: false }, auth: { ...manifest().auth, refreshableTokens: true }, taxonomy: { lookup: 'none', requiredAttributes: false, conditions: false, policyKinds: [] }, listing: { ...manifest().listing, inventoryUpdate: false, requiresCategory: false } }) } as never).message).toMatch(/is implemented but not declared/)
    const missing = registry.resolve('nope')
    expect(!missing.ok && missing.error.message).toBe('No adapter is registered for that provider.')
  })
  it('the registry freezes its manifest copies deeply and does not freeze the caller manifest', () => {
    const registry = new AdapterRegistry()
    const adapter = exampleAdapter()
    registry.register(adapter)
    const copy = registry.list()[0]
    expect(Object.isFrozen(copy)).toBe(true)
    expect(Object.isFrozen(copy?.auth)).toBe(true)
    expect(Object.isFrozen(copy?.auth.scopes)).toBe(true)
    expect(Object.isFrozen(adapter.manifest)).toBe(false)
  })
  it('the gate explains a refused context', async () => {
    const adapter = exampleAdapter()
    const ctx = { accountId: '11111111-1111-4111-8111-111111111111', scope: { providerKey: 'example', externalAccountId: 'a', region: 'EU', environment: 'production' as const, credentialRef: null, grantedScopes: [] } }
    const wrong = await callOperation(adapter, 'auth.health', { ...ctx, scope: { ...ctx.scope, providerKey: 'other' } }, {})
    expect(!wrong.ok && wrong.error.issues?.[0]).toMatchObject({ path: 'scope.providerKey', code: 'provider_mismatch', message: 'The account belongs to a different provider.' })
    const env = await callOperation(exampleAdapter({}, { ...manifest(), environments: ['sandbox'] }), 'auth.health', ctx, {})
    expect(!env.ok && env.error.issues?.[0]).toMatchObject({ path: 'scope.environment', code: 'environment_unsupported', message: 'This provider does not support that environment.' })
    const undeclared = await callOperation(exampleAdapter({}, { ...manifest(), operations: ['auth.health'], orders: { ...manifest().orders, polling: false }, taxonomy: { lookup: 'none', requiredAttributes: false, conditions: false, policyKinds: [] }, listing: { ...manifest().listing, inventoryUpdate: false, requiresCategory: false } }), 'orders.list', ctx, {})
    expect(!undeclared.ok && undeclared.error.message).toBe('The operation orders.list is not supported by this marketplace.')
    const withRequestId = await callOperation(adapter, 'auth.health', { ...ctx, requestId: 'bad id!' }, {})
    expect(!withRequestId.ok && withRequestId.error.code).toBe('validation_rejected')
    const raw = await callOperation(exampleAdapter({ checkHealth: async () => ({ ok: true, value: { nope: 1 } }) }), 'auth.health', ctx, {})
    expect(!raw.ok && [raw.error.code, raw.error.message]).toEqual(['internal', 'Error: the adapter returned a result that does not match the contract'])
    expect(adapterError('internal').message).toBe('The adapter failed unexpectedly.')
  })
})
