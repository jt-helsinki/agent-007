import { describe, expect, it } from 'vitest'
import {
  MATERIAL_FIELDS, NON_MATERIAL_CONTENT_FIELDS, PAYLOAD_SCHEMA_VERSION, STATE_FIELDS, RevisionError, approvalStatus, buildListingPayload, canPublish,
  classifyEdit, isMaterialEdit, money, payloadHash, payloadToJson, type ListingPayload, type MaterialContent, type PublishAccount, type PublishProduct,
  type RevisionRecord,
} from '../src/index.ts'

const content: MaterialContent = {
  title: 'Vintage brass lamp',
  description: 'Heavy brass desk lamp, works.',
  keywords: ['lamp', 'brass', 'vintage'],
  category: 'lighting',
  condition: 'used_good',
  attributes: { material: 'brass', height_cm: 42 },
  price: money(4500n, 'EUR'),
  images: [{ id: 'img-1', primary: true }, { id: 'img-2', primary: false }],
}
const account: PublishAccount = { enabled: true, overrides: {}, requiredFields: ['title', 'category', 'condition', 'price'] }
const product = (over: Partial<PublishProduct> = {}): PublishProduct => ({ status: 'UNLISTED', archived: false, version: 3, available: 1, content, ...over })
const approvedRevision = (over: Partial<RevisionRecord> = {}, payload: ListingPayload = buildListingPayload(content)): RevisionRecord => ({
  productVersion: 3, payload, payloadHash: payloadHash(payload), approved: true, ...over,
})

describe('the material field set (one definition)', () => {
  it('covers exactly the fields the specification names', () => {
    expect([...MATERIAL_FIELDS].sort()).toEqual(['attributes', 'category', 'condition', 'currency', 'description', 'images', 'keywords', 'overrides', 'price', 'title'])
    expect([...NON_MATERIAL_CONTENT_FIELDS]).toEqual(expect.arrayContaining(['internalNotes', 'location', 'cost']))
    for (const f of MATERIAL_FIELDS) expect(NON_MATERIAL_CONTENT_FIELDS as readonly string[]).not.toContain(f)
    for (const f of STATE_FIELDS) {
      expect(MATERIAL_FIELDS as readonly string[]).not.toContain(f)
      expect(NON_MATERIAL_CONTENT_FIELDS as readonly string[]).not.toContain(f)
    }
  })
  it('classifies edits and the version rule: content edits only', () => {
    for (const f of MATERIAL_FIELDS) expect(classifyEdit([f])).toEqual({ kind: 'material', bumpsVersion: true, invalidatesApproval: true })
    for (const f of NON_MATERIAL_CONTENT_FIELDS) expect(classifyEdit([f])).toEqual({ kind: 'non_material', bumpsVersion: true, invalidatesApproval: false })
    for (const f of STATE_FIELDS) expect(classifyEdit([f])).toEqual({ kind: 'state_only', bumpsVersion: false, invalidatesApproval: false })
    expect(classifyEdit(['onHand', 'status'])).toMatchObject({ bumpsVersion: false })
    expect(classifyEdit(['onHand', 'location'])).toMatchObject({ kind: 'non_material', bumpsVersion: true })
    expect(classifyEdit(['location', 'title'])).toMatchObject({ kind: 'material' })
    expect(classifyEdit([])).toEqual({ kind: 'none', bumpsVersion: false, invalidatesApproval: false })
    expect(() => classifyEdit(['nope'])).toThrow(RevisionError)
  })
})

// Pinned (and cross-checked with shasum over the hand-written canonical string): a change means every stored payload_hash changes.
const PINNED = '41aadfeae5b82d336a748aec22eee1833ec19fd4ca380e448a2e1a737c951703'

describe('payload hash', () => {
  const base = buildListingPayload(content)
  it('is 64 lowercase hex characters and stable', () => {
    expect(payloadHash(base)).toMatch(/^[0-9a-f]{64}$/)
    expect(payloadHash(buildListingPayload({ ...content }))).toBe(payloadHash(base))
    expect(payloadHash(base)).toBe(PINNED)
  })
  it('does not depend on attribute or override key order', () => {
    const a = buildListingPayload({ ...content, attributes: { a: 1, b: 2 } }, { x: 'y', z: 'w' })
    const b = buildListingPayload({ ...content, attributes: { b: 2, a: 1 } }, { z: 'w', x: 'y' })
    expect(payloadHash(a)).toBe(payloadHash(b))
  })
  it('writes money as a string pair and a schema version, with no floats or undefined', () => {
    const json = payloadToJson(base) as Record<string, unknown>
    expect(json.price).toEqual({ minor: '4500', currency: 'EUR' })
    expect(json.schemaVersion).toBe(PAYLOAD_SCHEMA_VERSION)
    expect(JSON.stringify(json)).toContain('"minor":"4500"')
  })
  const variants: [string, ListingPayload][] = [
    ['title', buildListingPayload({ ...content, title: 'Vintage brass lamp!' })],
    ['description', buildListingPayload({ ...content, description: 'Heavy brass desk lamp.' })],
    ['keywords content', buildListingPayload({ ...content, keywords: ['lamp', 'brass'] })],
    ['keywords order', buildListingPayload({ ...content, keywords: ['brass', 'lamp', 'vintage'] })],
    ['category', buildListingPayload({ ...content, category: 'home' })],
    ['condition', buildListingPayload({ ...content, condition: 'used_fair' })],
    ['attributes', buildListingPayload({ ...content, attributes: { material: 'brass', height_cm: 43 } })],
    ['price amount', buildListingPayload({ ...content, price: money(4501n, 'EUR') })],
    ['price currency', buildListingPayload({ ...content, price: money(4500n, 'USD') })],
    ['price removed', buildListingPayload({ ...content, price: null })],
    ['image order', buildListingPayload({ ...content, images: [{ id: 'img-2', primary: false }, { id: 'img-1', primary: true }] })],
    ['primary image', buildListingPayload({ ...content, images: [{ id: 'img-1', primary: false }, { id: 'img-2', primary: true }] })],
    ['image added', buildListingPayload({ ...content, images: [...content.images, { id: 'img-3', primary: false }] })],
    ['override added', buildListingPayload(content, { shippingProfile: 'small' })],
  ]
  for (const [name, variant] of variants) {
    it(`changes when ${name} changes (a material edit)`, () => {
      expect(payloadHash(variant)).not.toBe(payloadHash(base))
      expect(isMaterialEdit(base, variant)).toBe(true)
    })
  }
  it('the variants are pairwise different (no accidental collision)', () => {
    expect(new Set(variants.map(([, v]) => payloadHash(v))).size).toBe(variants.length)
  })
  it('refuses a float anywhere in attributes instead of hashing it', () => {
    expect(() => payloadHash(buildListingPayload({ ...content, attributes: { weight: 1.5 } }))).toThrow(/safe integers/)
  })
})

describe('approvalStatus', () => {
  const current = (payload: ListingPayload, productVersion = 3) => ({ productVersion, payloadHash: payloadHash(payload) })
  it('is valid only for an approved revision that matches the current payload', () => {
    const p = buildListingPayload(content)
    expect(approvalStatus(approvedRevision(), current(p))).toBe('valid')
    expect(approvalStatus(approvedRevision({ approved: false }), current(p))).toBe('not_approved')
  })
  it('a material edit invalidates it', () => {
    const edited = buildListingPayload({ ...content, title: 'New title' })
    expect(approvalStatus(approvedRevision(), current(edited, 4))).toBe('stale')
  })
  it('a non-material edit (version bumped, payload the same) does not', () => {
    expect(approvalStatus(approvedRevision({ productVersion: 3 }), current(buildListingPayload(content), 4))).toBe('valid')
  })
  it('a revision from a future product version is not valid', () => {
    expect(approvalStatus(approvedRevision({ productVersion: 9 }), current(buildListingPayload(content), 3))).toBe('stale')
  })
})

describe('canPublish', () => {
  it('allows a complete, approved, current revision', () => {
    expect(canPublish(approvedRevision(), product(), account)).toEqual({ ok: true })
  })
  it('allows it after a NON-material product edit (version bumped, payload unchanged)', () => {
    expect(canPublish(approvedRevision(), product({ version: 8 }), account)).toEqual({ ok: true })
  })
  it('blocks an unapproved revision', () => {
    expect(canPublish(approvedRevision({ approved: false }), product(), account)).toEqual({ ok: false, blocks: [{ code: 'revision_not_approved' }] })
  })
  it('blocks when approval belongs to an OLDER revision than the current content', () => {
    const edited: MaterialContent = { ...content, description: 'Rewritten after approval' }
    expect(canPublish(approvedRevision(), product({ version: 4, content: edited }), account)).toEqual({ ok: false, blocks: [{ code: 'approval_stale' }] })
  })
  it('blocks when a per-account override changed after approval', () => {
    expect(canPublish(approvedRevision(), product(), { ...account, overrides: { shippingProfile: 'large' } })).toEqual({ ok: false, blocks: [{ code: 'approval_stale' }] })
  })
  it('blocks and names missing channel fields', () => {
    const thin = buildListingPayload({ ...content, category: null, condition: '  ' })
    const decision = canPublish(approvedRevision({}, thin), product({ content: { ...content, category: null, condition: '  ' } }), account)
    expect(decision).toEqual({ ok: false, blocks: [{ code: 'missing_channel_fields', fields: ['category', 'condition'] }] })
  })
  it('an override can supply a channel field; an empty one cannot', () => {
    const noCategory: MaterialContent = { ...content, category: null }
    const withOverride = buildListingPayload(noCategory, { category: 'ebay-123' })
    const acct = { ...account, overrides: { category: 'ebay-123' } }
    expect(canPublish(approvedRevision({}, withOverride), product({ content: noCategory }), acct)).toEqual({ ok: true })
    const emptyOverride = buildListingPayload(noCategory, { category: '' })
    expect(canPublish(approvedRevision({}, emptyOverride), product({ content: noCategory }), { ...account, overrides: { category: '' } })).toMatchObject({ ok: false })
  })
  it('a missing price blocks when the channel requires it', () => {
    const free: MaterialContent = { ...content, price: null }
    expect(canPublish(approvedRevision({}, buildListingPayload(free)), product({ content: free }), account)).toEqual({
      ok: false, blocks: [{ code: 'missing_channel_fields', fields: ['price'] }],
    })
  })
  it('blocks archived, sold, out of stock and disabled accounts, and reports every reason', () => {
    const decision = canPublish(approvedRevision(), product({ archived: true, status: 'SOLD', available: 0 }), { ...account, enabled: false })
    expect(decision).toEqual({
      ok: false,
      blocks: [{ code: 'product_archived' }, { code: 'product_sold' }, { code: 'no_stock_available' }, { code: 'account_disabled' }],
    })
  })
  it('blocks a revision whose stored payload no longer hashes to its recorded hash', () => {
    const tampered = approvedRevision({ payloadHash: 'f'.repeat(64) })
    expect(canPublish(tampered, product(), account)).toMatchObject({ ok: false, blocks: expect.arrayContaining([{ code: 'revision_payload_corrupt' }]) })
  })
  it('stock and status changes never touch approval (only the hash decides)', () => {
    expect(canPublish(approvedRevision(), product({ available: 7, status: 'LISTED' }), account)).toEqual({ ok: true })
  })
})
