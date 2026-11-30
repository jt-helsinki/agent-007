// Mutation-testing additions (task C10): revision channel-field rules, product status events, listing display flags, canonical JSON and key messages.
import { describe, expect, it } from 'vitest'
import {
  aiInputScopeKey, buildListingPayload, canonicalJson, CanonicalError, canPublish, classifyEdit, commandMovementKey, deriveListingDisplay, hashCanonical, IdempotencyKeyError,
  isMaterialEdit, keySegment, money, nextProductStatus, orderLineMovementKey, payloadHash, RevisionError, sha256Bytes, type ListingDimensions, type MaterialContent,
  type PublishProduct, type RevisionRecord,
} from '../src/index.ts'

const content: MaterialContent = { title: 'Lamp', description: 'd', keywords: ['a'], category: 'lighting', condition: 'used', attributes: {}, price: money(100n, 'EUR'), images: [] }
const product: PublishProduct = { status: 'UNLISTED', archived: false, version: 1, available: 1, content }

describe('revision', () => {
  it('isMaterialEdit is false for an identical payload', () => {
    expect(isMaterialEdit(buildListingPayload(content), buildListingPayload({ ...content }))).toBe(false)
  })
  it('an unknown field is refused with its name', () => {
    try {
      classifyEdit(['nope'])
      throw new Error('expected a throw')
    } catch (e) {
      expect(e).toBeInstanceOf(RevisionError)
      expect((e as RevisionError).name).toBe('RevisionError')
      expect((e as RevisionError).code).toBe('unknown_field')
      expect((e as RevisionError).message).toBe('field "nope" is not classified as material, non-material or state')
    }
  })
  describe('a required channel field comes from the override when it has a value, else from the payload', () => {
    const decide = (overrides: Record<string, unknown>, required: string[]) => {
      const payload = buildListingPayload(content, overrides as never)
      const revision: RevisionRecord = { productVersion: 1, payload, payloadHash: payloadHash(payload), approved: true }
      return canPublish(revision, { ...product, content }, { enabled: true, overrides: overrides as never, requiredFields: required })
    }
    it.each([['x'], [['a']], [{ a: 1 }], [0], [false], [1]])('a set override %j counts as present', (value) => {
      expect(decide({ shipping: value }, ['shipping'])).toEqual({ ok: true })
    })
    it.each([[null], [''], ['    '], [[]], [{}]])('an empty override %j counts as missing', (value) => {
      expect(decide({ shipping: value }, ['shipping'])).toEqual({ ok: false, blocks: [{ code: 'missing_channel_fields', fields: ['shipping'] }] })
    })
    it('an empty override falls back to the payload value', () => {
      expect(decide({ title: '' }, ['title'])).toEqual({ ok: true })
      expect(decide({ title: '  ' }, ['title'])).toEqual({ ok: true })
      expect(decide({ title: [] }, ['title'])).toEqual({ ok: true })
      expect(decide({ title: {} }, ['title'])).toEqual({ ok: true })
    })
    it('an absent override uses the payload and a missing payload value blocks; empty arrays and objects there block too', () => {
      expect(decide({}, ['title', 'category'])).toEqual({ ok: true })
      expect(decide({}, ['nothing'])).toMatchObject({ ok: false })
      const emptyTitle = { ...content, title: '', keywords: [], attributes: {}, description: null }
      const payload = buildListingPayload(emptyTitle)
      const revision: RevisionRecord = { productVersion: 1, payload, payloadHash: payloadHash(payload), approved: true }
      const out = canPublish(revision, { ...product, content: emptyTitle }, { enabled: true, overrides: {}, requiredFields: ['title', 'keywords', 'attributes', 'description', 'category'] })
      expect(out).toEqual({ ok: false, blocks: [{ code: 'missing_channel_fields', fields: ['title', 'keywords', 'attributes', 'description'] }] })
    })
  })
})

describe('product status events', () => {
  it('a sold product with a live listing stays SOLD with critical exposure; others do not move', () => {
    expect(nextProductStatus('SOLD', { type: 'listing_confirmed_active' })).toMatchObject({ ok: true, status: 'SOLD', changed: false, flags: { criticalExposure: true } })
    expect(nextProductStatus('LISTED', { type: 'listing_confirmed_active' })).toMatchObject({ status: 'LISTED', changed: false, flags: { criticalExposure: false } })
  })
  it('SOLD stays SOLD on a sale and a delist-confirmation; a bad event is invalid', () => {
    expect(nextProductStatus('SOLD', { type: 'sale_committed', onHandAfter: 0 })).toMatchObject({ ok: true, status: 'SOLD', changed: false })
    expect(nextProductStatus('SOLD', { type: 'all_listings_confirmed_inactive', stockAvailable: true })).toMatchObject({ ok: true, status: 'SOLD', changed: false })
    expect(nextProductStatus('SOLD', { type: 'sale_committed', onHandAfter: -1 })).toEqual({ ok: false, error: { code: 'invalid_event', from: 'SOLD', event: 'sale_committed' } })
    expect(nextProductStatus('LISTED', { type: 'sale_committed', onHandAfter: 1.5 })).toMatchObject({ ok: false })
    expect(nextProductStatus('LISTED', { type: 'sale_committed', onHandAfter: 0 })).toMatchObject({ ok: true, status: 'SOLD', changed: true })
    expect(nextProductStatus('LISTED', { type: 'sale_committed', onHandAfter: 2 })).toMatchObject({ ok: true, status: 'LISTED', changed: false })
    expect(nextProductStatus('LISTED', { type: 'sale_committed', onHandAfter: 0 }).ok && 'x').toBe('x')
  })
  it('an unknown event type is an invalid_event', () => {
    expect(nextProductStatus('LISTED', { type: 'bogus' } as never)).toEqual({ ok: false, error: { code: 'invalid_event', from: 'LISTED', event: 'bogus' } })
  })
  it('restock requires counts and a verified remote state', () => {
    expect(nextProductStatus('SOLD', { type: 'restock_approved', availableAfter: 2, remoteStateVerified: true })).toMatchObject({ ok: true, status: 'UNLISTED', changed: true })
    expect(nextProductStatus('SOLD', { type: 'restock_approved', availableAfter: 0, remoteStateVerified: true })).toMatchObject({ ok: false, error: { code: 'no_stock_to_restore' } })
    expect(nextProductStatus('SOLD', { type: 'restock_approved', availableAfter: 2, remoteStateVerified: false })).toMatchObject({ ok: false, error: { code: 'remote_state_not_verified' } })
    expect(nextProductStatus('LISTED', { type: 'restock_approved', availableAfter: 2, remoteStateVerified: true })).toMatchObject({ ok: false, error: { code: 'illegal_transition' } })
    expect(nextProductStatus('SOLD', { type: 'restock_approved', availableAfter: -1, remoteStateVerified: true })).toMatchObject({ ok: false, error: { code: 'invalid_event' } })
    expect(nextProductStatus('SOLD', { type: 'restock_approved', availableAfter: 1, remoteStateVerified: 'yes' as never })).toMatchObject({ ok: false, error: { code: 'invalid_event' } })
  })
})

describe('deriveListingDisplay flags', () => {
  const base: ListingDimensions = { desired: 'inactive', observed: 'inactive', operation: 'idle', drift: false, lastError: null, lastObservedAt: null }
  const d = (over: Partial<ListingDimensions>) => deriveListingDisplay({ ...base, ...over })
  it('reports state, reason and whether it is converging', () => {
    expect(d({ observed: 'sold' })).toMatchObject({ state: 'Sold', reason: 'observed_sold', converging: false })
    expect(d({ operation: 'failed', lastError: 'boom' })).toMatchObject({ state: 'Failed', reason: 'operation_failed', converging: false, error: 'boom' })
    expect(d({ operation: 'failed' })).toMatchObject({ state: 'Failed', reason: 'operation_failed_without_error', converging: false, error: null })
    expect(d({ operation: 'delisting' })).toMatchObject({ state: 'Delisting', reason: 'operation_delisting', converging: true })
    expect(d({ operation: 'publishing' })).toMatchObject({ state: 'Publishing', reason: 'operation_publishing', converging: true })
    expect(d({ operation: 'updating' })).toMatchObject({ state: 'Publishing', reason: 'operation_updating', converging: true })
    expect(d({ observed: 'unknown', drift: true })).toMatchObject({ state: 'Unknown', reason: 'observed_unknown', converging: false })
    expect(d({ drift: true })).toMatchObject({ state: 'Drift', reason: 'drift_flag', converging: false })
    expect(d({ observed: 'active', desired: 'active' })).toMatchObject({ state: 'Active', reason: 'observed_active_desired_active', converging: false })
    expect(d({ observed: 'active', desired: 'inactive' })).toMatchObject({ state: 'Delisting', reason: 'delist_owed', converging: true })
    expect(d({ observed: 'inactive', desired: 'active' })).toMatchObject({ state: 'Publishing', reason: 'publish_owed', converging: true })
    expect(d({ observed: 'draft', desired: 'inactive' })).toMatchObject({ state: 'Delisted', reason: 'not_live_desired_inactive', converging: false })
  })
})

describe('canonical JSON messages', () => {
  const fail = (value: unknown): string => {
    try {
      canonicalJson(value)
    } catch (e) {
      expect(e).toBeInstanceOf(CanonicalError)
      expect((e as CanonicalError).name).toBe('CanonicalError')
      return (e as CanonicalError).message
    }
    throw new Error('expected a CanonicalError')
  }
  it('names the path of the offending value', () => {
    expect(fail(undefined)).toBe('$: undefined is not allowed (omit the key or use null)')
    expect(fail({ a: undefined })).toBe('$.a: undefined is not allowed (omit the key or use null)')
    expect(fail({ a: [1, 1.5] })).toBe('$.a[1]: only safe integers are allowed (no floats, NaN or Infinity)')
    expect(fail('\ud800')).toBe('$: lone surrogate in string')
    expect(fail({ '\ud800': 1 })).toBe('$: lone surrogate in a key')
    expect(fail([new Date()])).toBe('$[0]: only plain objects and arrays are allowed')
    expect(fail({ [Symbol('s')]: 1 })).toBe('$: symbol keys are not allowed')
    expect(fail({ get g() { return 1 } })).toBe('$.g: getters and setters are not allowed')
    expect(fail(Object.assign([], { length: 2 }))).toBe('$[0]: sparse arrays are not allowed')
    expect(fail(() => 1)).toBe('$: a function cannot be serialised')
    expect(fail(Symbol('x'))).toBe('$: a symbol cannot be serialised')
    const nested = (levels: number): unknown => Array.from({ length: levels }).reduce((acc: unknown) => [acc], 0)
    expect(canonicalJson(nested(64))).toBe(`${'['.repeat(64)}0${']'.repeat(64)}`)
    expect(fail(nested(65))).toBe(`${'$' + '[0]'.repeat(65)}: nested deeper than 64 levels`)
  })
  it('writes primitives and orders keys', () => {
    expect(canonicalJson({ b: [true, false, null, 0, -0, 5, 12n, 'é'], a: {} })).toBe('{"a":{},"b":[true,false,null,0,0,5,"12","é"]}')
    expect(canonicalJson(-0)).toBe('0')
    expect(canonicalJson(0)).toBe('0')
    expect(canonicalJson(-7)).toBe('-7')
  })
  it('hashes known vectors, including the multi-block and the 2^32 length path', () => {
    expect(sha256Bytes(new Uint8Array())).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Bytes(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Bytes(new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1')
    expect(sha256Bytes(new Uint8Array(1000).fill(97))).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3')
    expect(hashCanonical({ a: 1 })).toBe(sha256Bytes(new TextEncoder().encode('{"a":1}')))
  })
})

describe('idempotency key messages', () => {
  const fail = (fn: () => unknown): string => {
    try {
      fn()
    } catch (e) {
      expect(e).toBeInstanceOf(IdempotencyKeyError)
      expect((e as Error).name).toBe('IdempotencyKeyError')
      return (e as Error).message
    }
    throw new Error('expected an IdempotencyKeyError')
  }
  it('says what is wrong', () => {
    expect(fail(() => keySegment(''))).toBe('a key segment must be a non-empty string')
    expect(fail(() => keySegment(5 as never))).toBe('a key segment must be a non-empty string')
    expect(keySegment('a b/é')).toBe('a%20b%2F%C3%A9')
    expect(fail(() => orderLineMovementKey({ orderLineId: 'L', transition: 'nope' as never }))).toBe('unknown transition nope')
    expect(fail(() => orderLineMovementKey({ orderLineId: 'L', transition: 'sale', discriminator: 'd' }))).toBe('transition sale takes no discriminator')
    expect(fail(() => commandMovementKey({ reason: 'nope' as never, clientKey: 'k' }))).toBe('unknown movement reason nope')
    const base = { workspaceId: 'w', productId: 'p', inputHash: 'h', provider: 'x', model: 'm', promptVersion: 'v' }
    for (const schemaVersion of [0, -1, 1.5, Number.NaN]) expect(fail(() => aiInputScopeKey({ ...base, schemaVersion }))).toBe('schemaVersion must be a positive integer')
    expect(aiInputScopeKey({ ...base, schemaVersion: 1 })).toBe('ai:v1:w:p:h:x:m:v:1')
    expect(fail(() => keySegment('\ud800'))).toBe('a key segment must be well-formed Unicode (no lone surrogates)')
    expect(fail(() => commandMovementKey({ reason: 'initial_stock', clientKey: 'k'.repeat(300) }))).toBe('key longer than 255 characters')
  })
})
