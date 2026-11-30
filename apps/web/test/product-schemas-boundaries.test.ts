// Mutation-testing additions (task C10): exact limits and messages of the product input schemas (pure, no database).
import { describe, expect, it } from 'vitest'
import { attributesInput, auditListInput, createProductInput, listProductsInput, moneyInput, productPatchInput, reorderImagesInput, skuInput, updateProductInput } from '../src/server/product-schemas'

const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) => (r.success ? [] : r.error!.issues.map((i) => i.message))
const uuid = '11111111-1111-4111-8111-111111111111'

describe('moneyInput', () => {
  it('accepts zero and positive amounts, refuses negatives and bad wire forms with invalid_money', () => {
    expect(moneyInput.parse({ minor: '0', currency: 'EUR' })).toEqual({ minor: 0n, currency: 'EUR' })
    expect(moneyInput.parse({ minor: '1', currency: 'EUR' }).minor).toBe(1n)
    for (const bad of [{ minor: '-1', currency: 'EUR' }, { minor: '-0', currency: 'EUR' }, { minor: '1.5', currency: 'EUR' }, { minor: '1', currency: 'XXX' }, { minor: '9'.repeat(25), currency: 'EUR' }]) {
      expect(messages(moneyInput.safeParse(bad)), JSON.stringify(bad)).toEqual(['invalid_money'])
    }
    expect(moneyInput.safeParse({ minor: '1'.repeat(26), currency: 'EUR' }).success).toBe(false)
    expect(moneyInput.safeParse({ minor: '1', currency: 'EU' }).success).toBe(false)
    expect(moneyInput.safeParse({ minor: '1', currency: 'EURO' }).success).toBe(false)
  })
})

describe('attributesInput', () => {
  it('allows 50 keys and 16 KiB, refuses more with invalid_attributes', () => {
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 1]))
    expect(attributesInput.safeParse(keys(50)).success).toBe(true)
    expect(messages(attributesInput.safeParse(keys(51)))).toEqual(['invalid_attributes'])
    const sized = (extra: number) => ({ a: 'x'.repeat(extra) })
    const base = JSON.stringify(sized(0)).length
    expect(attributesInput.safeParse(sized(16 * 1024 - base)).success).toBe(true)
    expect(messages(attributesInput.safeParse(sized(16 * 1024 - base + 1)))).toEqual(['invalid_attributes'])
    expect(messages(attributesInput.safeParse({ w: 1.5 }))).toEqual(['invalid_attributes'])
    expect(attributesInput.safeParse({ [''.padEnd(60, 'k')]: 1 }).success).toBe(true)
    expect(attributesInput.safeParse({ [''.padEnd(61, 'k')]: 1 }).success).toBe(false)
    expect(attributesInput.safeParse({ '': 1 }).success).toBe(false)
  })
})

describe('text fields', () => {
  it('blank optional text becomes null, absent stays absent, text is trimmed and capped', () => {
    expect(createProductInput.parse({ originalTitle: 'x', title: '   ', description: '', category: ' ', condition: '\t', location: ' ' })).toMatchObject({ title: null, description: null, category: null, condition: null, location: null })
    expect('title' in createProductInput.parse({ originalTitle: 'x' })).toBe(false)
    expect(createProductInput.parse({ originalTitle: ' x ', title: ' t ' })).toMatchObject({ originalTitle: 'x', title: 't' })
    expect(createProductInput.parse({ originalTitle: 'x', title: null }).title).toBeNull()
    const long = (n: number) => 'a'.repeat(n)
    for (const [field, max] of [['originalTitle', 200], ['title', 200], ['description', 10_000], ['category', 100], ['condition', 60], ['location', 100]] as const) {
      expect(createProductInput.safeParse({ originalTitle: 'x', [field]: long(max) }).success, `${field} at ${max}`).toBe(true)
      expect(createProductInput.safeParse({ originalTitle: 'x', [field]: long(max + 1) }).success, `${field} over ${max}`).toBe(false)
    }
    expect(createProductInput.safeParse({ originalTitle: '' }).success).toBe(false)
  })
  it('keywords: 50 of up to 60 characters, trimmed, de-duplicated', () => {
    expect(createProductInput.parse({ originalTitle: 'x', keywords: [' a ', 'a', 'b'] }).keywords).toEqual(['a', 'b'])
    const kws = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`)
    expect(createProductInput.safeParse({ originalTitle: 'x', keywords: kws(50) }).success).toBe(true)
    expect(createProductInput.safeParse({ originalTitle: 'x', keywords: kws(51) }).success).toBe(false)
    expect(createProductInput.safeParse({ originalTitle: 'x', keywords: ['a'.repeat(60)] }).success).toBe(true)
    expect(createProductInput.safeParse({ originalTitle: 'x', keywords: ['a'.repeat(61)] }).success).toBe(false)
    expect(createProductInput.safeParse({ originalTitle: 'x', keywords: ['  '] }).success).toBe(false)
  })
  it('currency, SKU and initial stock limits', () => {
    for (const ok of ['EUR', 'USD']) expect(createProductInput.safeParse({ originalTitle: 'x', currency: ok }).success).toBe(true)
    for (const bad of ['eur', 'EU', 'EURO', 'E1R', '']) expect(createProductInput.safeParse({ originalTitle: 'x', currency: bad }).success).toBe(false)
    expect(skuInput.parse(' A-1 ')).toBe('A-1')
    expect(skuInput.safeParse('a'.repeat(64)).success).toBe(true)
    for (const bad of ['a'.repeat(65), '', '-a', '.a', 'a b', 'a/b']) expect(skuInput.safeParse(bad).success).toBe(false)
    expect(createProductInput.safeParse({ originalTitle: 'x', initialStock: 0 }).success).toBe(true)
    expect(createProductInput.safeParse({ originalTitle: 'x', initialStock: 1_000_000 }).success).toBe(true)
    expect(createProductInput.safeParse({ originalTitle: 'x', initialStock: 1_000_001 }).success).toBe(false)
    expect(createProductInput.safeParse({ originalTitle: 'x', initialStock: -1 }).success).toBe(false)
    expect(createProductInput.parse({ originalTitle: 'x', cost: null, defaultPrice: { minor: '0', currency: 'EUR' } })).toMatchObject({ cost: null, defaultPrice: { minor: 0n } })
  })
})

describe('patch and update inputs', () => {
  it('a patch needs a defined field; null clears the nullable ones; other fields are not nullable', () => {
    expect(messages(productPatchInput.safeParse({}))).toEqual(['empty_patch'])
    expect(messages(productPatchInput.safeParse({ title: undefined }))).toEqual(['empty_patch'])
    expect(productPatchInput.safeParse({ title: null }).success).toBe(true)
    expect(productPatchInput.safeParse({ cost: null }).success).toBe(true)
    expect(productPatchInput.safeParse({ defaultPrice: null }).success).toBe(true)
    expect(productPatchInput.safeParse({ originalTitle: null }).success).toBe(false)
    expect(productPatchInput.safeParse({ keywords: null }).success).toBe(false)
    expect(productPatchInput.safeParse({ currency: 'usd' }).success).toBe(false)
    expect(productPatchInput.safeParse({ unknown: 1 }).success).toBe(false)
  })
  it('the expected version is an integer from 1 to int32', () => {
    const v = (expectedVersion: unknown) => updateProductInput.safeParse({ id: uuid, expectedVersion, patch: { title: 'x' } }).success
    expect(v(1)).toBe(true)
    expect(v(2_147_483_647)).toBe(true)
    for (const bad of [0, -1, 2_147_483_648, 1.5, '1', null]) expect(v(bad)).toBe(false)
  })
})

describe('list, audit and image inputs', () => {
  it('limits every list parameter at its boundary', () => {
    const ok = (o: object) => listProductsInput.safeParse(o).success
    expect(ok({ page: 1 })).toBe(true)
    expect(ok({ page: 100_000 })).toBe(true)
    expect(ok({ page: 100_001 })).toBe(false)
    expect(ok({ pageSize: 100 })).toBe(true)
    expect(ok({ pageSize: 101 })).toBe(false)
    expect(ok({ pageSize: 0 })).toBe(false)
    expect(ok({ search: 'a'.repeat(200) })).toBe(true)
    expect(ok({ search: 'a'.repeat(201) })).toBe(false)
    expect(listProductsInput.parse({ search: '  hi  ' }).search).toBe('hi')
    expect(ok({ statuses: ['UNLISTED', 'LISTED', 'SOLD'] })).toBe(true)
    expect(ok({ statuses: ['UNLISTED', 'LISTED', 'SOLD', 'UNLISTED'] })).toBe(false)
    expect(ok({ reviewStatuses: ['draft', 'approved', 'draft', 'approved'] })).toBe(false)
    expect(ok({ categories: Array.from({ length: 20 }, () => 'c') })).toBe(true)
    expect(ok({ categories: Array.from({ length: 21 }, () => 'c') })).toBe(false)
    expect(ok({ categories: ['c'.repeat(100)] })).toBe(true)
    expect(ok({ categories: ['c'.repeat(101)] })).toBe(false)
    expect(ok({ conditions: Array.from({ length: 21 }, () => 'c') })).toBe(false)
    expect(ok({ conditions: ['c'.repeat(60)] })).toBe(true)
    expect(ok({ conditions: ['c'.repeat(61)] })).toBe(false)
    for (const archived of ['exclude', 'only', 'include']) expect(ok({ archived })).toBe(true)
    expect(ok({ archived: 'all' })).toBe(false)
    for (const sort of ['created', 'updated', 'sku', 'title', 'price', 'stock']) expect(ok({ sort })).toBe(true)
    expect(ok({ direction: 'asc' })).toBe(true)
    expect(ok({ direction: 'up' })).toBe(false)
  })
  it('audit paging and image id lists', () => {
    const a = (o: object) => auditListInput.safeParse({ productId: uuid, ...o }).success
    expect(a({ page: 100_000, pageSize: 100 })).toBe(true)
    expect(a({ page: 100_001 })).toBe(false)
    expect(a({ pageSize: 101 })).toBe(false)
    expect(a({ page: 0 })).toBe(false)
    const ids = (n: number) => Array.from({ length: n }, () => uuid)
    expect(reorderImagesInput.safeParse({ productId: uuid, orderedImageIds: ids(24) }).success).toBe(true)
    expect(reorderImagesInput.safeParse({ productId: uuid, orderedImageIds: ids(25) }).success).toBe(false)
    expect(reorderImagesInput.safeParse({ productId: uuid, orderedImageIds: ['nope'] }).success).toBe(false)
  })
})
