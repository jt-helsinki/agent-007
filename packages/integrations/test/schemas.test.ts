import { describe, expect, it } from 'vitest'
import {
  accountContextSchema, accountScopeSchema, attributeDefinitionSchema, authGrantSchema, beginAuthInputSchema, connectionHealthSchema, credentialRefSchema, listingDraftSchema, listingPatchSchema,
  moneySchema, orderSchema, orderPageSchema, pageSchema, reconcileListingsInputSchema, reconcileListingsResultSchema, reconcileOrdersInputSchema, remoteListingSchema, cursorSchema, categorySchema,
  providerKeySchema, MAX_RECONCILE_ITEMS, completeAuthInputSchema, listingWriteResultSchema, validationReportSchema, searchCategoriesInputSchema,
} from '../src/index.ts'
import { z } from 'zod'
import { ACCOUNT_ID, ctx, draft, NOW, order, remoteListing } from './fixtures.ts'

const accepts = (s: z.ZodType, v: unknown) => expect(s.safeParse(v).success).toBe(true)
const rejects = (s: z.ZodType, v: unknown) => expect(s.safeParse(v).success).toBe(false)

describe('money wire format', () => {
  it('accepts domain currencies, int64 extremes and negatives', () => {
    for (const currency of ['EUR', 'JPY', 'KWD', 'CAD', 'AUD', 'NZD', 'ISK', 'RON', 'BGN']) accepts(moneySchema, { minor: '100', currency })
    accepts(moneySchema, { minor: '9223372036854775807', currency: 'EUR' })
    accepts(moneySchema, { minor: '-9223372036854775808', currency: 'EUR' })
    accepts(moneySchema, { minor: '0', currency: 'EUR' })
  })
  it('rejects floats, numbers, bigint, overflow, leading zeros, unknown currencies, extra keys', () => {
    for (const minor of ['1.5', '01', '-', '', '1e3', ' 1', '9223372036854775808', '-9223372036854775809', '99999999999999999999']) rejects(moneySchema, { minor, currency: 'EUR' })
    rejects(moneySchema, { minor: 100, currency: 'EUR' })
    rejects(moneySchema, { minor: 100n, currency: 'EUR' })
    rejects(moneySchema, { minor: '100', currency: 'XXX' })
    rejects(moneySchema, { minor: '100', currency: 'eur' })
    rejects(moneySchema, { minor: '100', currency: 'toString' })
    rejects(moneySchema, { minor: '100', currency: 'EUR', rate: 1 })
  })
})

describe('account scope: a reference, never a secret', () => {
  it('accepts a scope and a context', () => {
    accepts(accountScopeSchema, ctx().scope)
    accepts(accountContextSchema, { accountId: ACCOUNT_ID, scope: ctx().scope, requestId: 'job:1' })
    accepts(accountScopeSchema, { ...ctx().scope, region: null, credentialRef: null })
  })
  it('rejects secret-shaped references, unknown environments and extra fields (no token field exists)', () => {
    for (const ref of ['has space', 'tok en', '', 'a'.repeat(201), '-leading', 'new\nline', 'ünï']) rejects(credentialRefSchema, ref)
    accepts(credentialRefSchema, 'vault:acct-1/v2')
    rejects(accountScopeSchema, { ...ctx().scope, accessToken: 'abc' })
    rejects(accountScopeSchema, { ...ctx().scope, refreshToken: 'abc' })
    rejects(accountScopeSchema, { ...ctx().scope, environment: 'live' })
    rejects(accountScopeSchema, { ...ctx().scope, providerKey: 'Bad Key' })
    rejects(accountContextSchema, { accountId: 'not-a-uuid', scope: ctx().scope })
  })
  it('provider keys match the database CHECK format', () => {
    for (const k of ['example', 'a1_b2', 'x']) accepts(providerKeySchema, k)
    for (const k of ['', 'Example', '1a', 'a-b', 'a b', 'a'.repeat(41)]) rejects(providerKeySchema, k)
  })
})

describe('auth: results carry references and codes, never secrets', () => {
  const grant = { credentialRef: 'vault:1', externalAccountId: 'acct-1', region: null, grantedScopes: ['a'], accessExpiresAt: NOW }
  it('accepts grants and health', () => {
    accepts(authGrantSchema, grant)
    for (const status of ['healthy', 'degraded', 'failing', 'reauth_required']) accepts(connectionHealthSchema, { status, checkedAt: NOW, accessExpiresAt: null, missingScopes: [], reason: null })
  })
  it('rejects token fields, the unknown status and free-text reasons', () => {
    rejects(authGrantSchema, { ...grant, accessToken: 'x' })
    rejects(authGrantSchema, { ...grant, refreshToken: 'x' })
    rejects(connectionHealthSchema, { status: 'unknown', checkedAt: NOW, accessExpiresAt: null, missingScopes: [], reason: null })
    rejects(connectionHealthSchema, { status: 'healthy', checkedAt: NOW, accessExpiresAt: null, missingScopes: [], reason: 'The token abc was rejected' })
    rejects(connectionHealthSchema, { status: 'healthy', checkedAt: 'yesterday', accessExpiresAt: null, missingScopes: [], reason: null })
  })
  it('begin and complete inputs bound the state, code challenge and redirect', () => {
    accepts(beginAuthInputSchema, { redirectUri: 'https://app.example/cb', state: 's'.repeat(16) })
    rejects(beginAuthInputSchema, { redirectUri: 'javascript:alert(1)', state: 's'.repeat(16) })
    rejects(beginAuthInputSchema, { redirectUri: 'https://app.example/cb', state: 'short' })
    rejects(beginAuthInputSchema, { redirectUri: 'https://app.example/cb', state: 's'.repeat(16), clientSecret: 'x' })
    accepts(completeAuthInputSchema, { code: 'abc', state: 's'.repeat(16), redirectUri: 'https://app.example/cb', codeVerifier: 'v'.repeat(43) })
    rejects(completeAuthInputSchema, { code: '', state: 's'.repeat(16), redirectUri: 'https://app.example/cb' })
  })
})

describe('listing draft', () => {
  it('accepts a draft and a patch', () => {
    accepts(listingDraftSchema, draft())
    accepts(listingPatchSchema, { title: 'x' })
    accepts(listingPatchSchema, { price: { minor: '5', currency: 'USD' }, quantity: 0 })
  })
  it('rejects an empty patch, unknown fields, float quantity, bad ids', () => {
    rejects(listingPatchSchema, {})
    rejects(listingPatchSchema, { productId: draft().productId })
    rejects(listingDraftSchema, { ...draft(), quantity: 1.5 })
    rejects(listingDraftSchema, { ...draft(), quantity: -1 })
    rejects(listingDraftSchema, { ...draft(), price: { minor: '1.5', currency: 'EUR' } })
    rejects(listingDraftSchema, { ...draft(), extra: 1 })
    rejects(listingDraftSchema, { ...draft(), mode: 'barter' })
    rejects(listingDraftSchema, { ...draft(), images: [{ imageId: 'nope', mimeType: 'image/jpeg', bytes: 1 }] })
    rejects(listingDraftSchema, { ...draft(), policies: { telepathy: 'x' } })
    rejects(listingDraftSchema, { ...draft(), sku: 'has space' })
  })
})

describe('orders: buyer data is minimised', () => {
  it('accepts a normalised order and a page', () => {
    accepts(orderSchema, order())
    accepts(orderPageSchema, { items: [order()], nextCursor: 'abc' })
    accepts(orderPageSchema, { items: [], nextCursor: null })
  })
  it('refuses names, addresses, emails and phones anywhere in the order', () => {
    for (const extra of [{ name: 'Jane' }, { email: 'j@x.example' }, { phone: '555' }, { address: { line1: 'x' } }, { shippingAddress: {} }]) {
      rejects(orderSchema, { ...order(), buyer: { ...order().buyer, ...extra } })
      rejects(orderSchema, { ...order(), ...extra })
    }
    rejects(orderSchema, { ...order(), lines: [{ ...order().lines[0], buyerNote: 'hi' }] })
    rejects(orderSchema, { ...order(), buyer: { ref: 'Jane Doe', countryCode: 'DE' } })
    rejects(orderSchema, { ...order(), buyer: { ref: 'b', countryCode: 'DEU' } })
  })
  it('checks consistency: lines, unique line ids, paidAt, statuses', () => {
    rejects(orderSchema, { ...order(), lines: [] })
    rejects(orderSchema, { ...order(), lines: [order().lines[0], order().lines[0]] })
    rejects(orderSchema, { ...order(), paidAt: null })
    accepts(orderSchema, { ...order(), payment: 'pending', paidAt: null })
    rejects(orderSchema, { ...order(), payment: 'settled' })
    rejects(orderSchema, { ...order(), fulfilment: 'lost' })
    rejects(orderSchema, { ...order(), lines: [{ ...order().lines[0], quantity: 0 }] })
  })
})

describe('listings, taxonomy, paging, reconcile', () => {
  it('remote listing uses the observed-state vocabulary and http(s) urls', () => {
    accepts(remoteListingSchema, remoteListing())
    accepts(remoteListingSchema, remoteListing({ state: 'unknown', url: null, price: null, quantity: null, publishedAt: null }))
    rejects(remoteListingSchema, { ...remoteListing(), state: 'published' })
    rejects(remoteListingSchema, { ...remoteListing(), url: 'javascript:alert(1)' })
    rejects(remoteListingSchema, { ...remoteListing(), raw: {} })
    accepts(listingWriteResultSchema, { listing: remoteListing(), replayed: true })
    rejects(listingWriteResultSchema, { listing: remoteListing() })
  })
  it('cursors are opaque printable strings', () => {
    accepts(cursorSchema, 'abc_123')
    for (const c of ['', 'has space', 'a'.repeat(1025), 'new\nline']) rejects(cursorSchema, c)
    rejects(pageSchema(z.number()), { items: [1], nextCursor: '' })
    rejects(pageSchema(z.number()), { items: [1] })
  })
  it('categories and attributes', () => {
    accepts(categorySchema, { id: 'c', name: 'n', path: ['a'], leaf: true, parentId: null, childIds: [] })
    accepts(searchCategoriesInputSchema, { query: ' lamp ', page: { limit: 10 } })
    rejects(searchCategoriesInputSchema, { query: '   ' })
    rejects(searchCategoriesInputSchema, { query: 'a', page: { limit: 0 } })
    const attr = { key: 'k', name: 'K', kind: 'enum', required: true, multiValued: false, allowedValues: ['a'], allowCustomValues: false, maxLength: null }
    accepts(attributeDefinitionSchema, attr)
    rejects(attributeDefinitionSchema, { ...attr, allowedValues: [] })
    rejects(attributeDefinitionSchema, { ...attr, kind: 'text' })
    accepts(attributeDefinitionSchema, { ...attr, kind: 'text', allowedValues: [], maxLength: 50 })
  })
  it('reconcile is bounded and per-item', () => {
    const ref = { listingId: 'L', offerId: null }
    accepts(reconcileListingsInputSchema, { refs: [ref] })
    rejects(reconcileListingsInputSchema, { refs: [] })
    rejects(reconcileListingsInputSchema, { refs: Array.from({ length: MAX_RECONCILE_ITEMS + 1 }, () => ref) })
    accepts(reconcileOrdersInputSchema, { externalOrderIds: ['O'] })
    rejects(reconcileOrdersInputSchema, { externalOrderIds: [] })
    accepts(reconcileListingsResultSchema, { observedAt: NOW, items: [{ outcome: 'found', ref, listing: remoteListing() }, { outcome: 'missing', ref }, { outcome: 'error', ref, error: { code: 'unavailable', message: 'down', retryable: true, outcomeUnknown: false } }] })
    rejects(reconcileListingsResultSchema, { observedAt: NOW, items: [{ outcome: 'error', ref, error: { code: 'unavailable', message: 'down', retryable: false, outcomeUnknown: false } }] })
    rejects(reconcileListingsResultSchema, { observedAt: NOW, items: [{ outcome: 'found', ref }] })
  })
  it('validation report: valid must match the issues', () => {
    const e = { path: 'title', code: 'title_required', severity: 'error', message: 'x' }
    accepts(validationReportSchema, { valid: false, issues: [e], checkedAt: NOW })
    accepts(validationReportSchema, { valid: true, issues: [{ ...e, severity: 'warning' }], checkedAt: NOW })
    rejects(validationReportSchema, { valid: true, issues: [e], checkedAt: NOW })
    rejects(validationReportSchema, { valid: false, issues: [], checkedAt: NOW })
    rejects(validationReportSchema, { valid: false, issues: [{ ...e, severity: 'fatal' }], checkedAt: NOW })
    rejects(validationReportSchema, { valid: false, issues: [{ ...e, path: 'has space' }], checkedAt: NOW })
  })
})
