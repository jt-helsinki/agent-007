// Task M04: channel overrides reach the draft the adapter receives (pure, no database).
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { buildListingPayload, money, type MaterialContent } from '@marketplace/domain'
import { createMockProvider } from '@marketplace/integrations/mock'
import { buildDraft } from '../src/listings/draft.ts'

const content: MaterialContent = {
  title: 'Product title', description: 'Product description', keywords: ['k'], category: 'cat-1', condition: 'used', attributes: { colour: 'red' }, price: money(1999n, 'EUR'), images: [],
}
const manifest = createMockProvider().manifest
const draft = (overrides: Record<string, never>) => {
  const result = buildDraft({ productId: 'p', sku: 'P-1', payload: buildListingPayload(content, overrides), manifest, available: 2, media: [] })
  assert.equal(result.ok, true)
  return result.ok ? result.draft : (undefined as never)
}

describe('buildDraft with channel overrides', () => {
  test('inherits the product values without overrides', () => {
    const d = draft({})
    assert.equal(d.title, 'Product title')
    assert.deepEqual(d.price, { minor: '1999', currency: 'EUR' })
    assert.equal(d.categoryId, 'cat-1')
    assert.deepEqual(d.attributes, { colour: 'red' })
    assert.deepEqual(d.policies, {})
  })

  test('an override wins: title, description, price, category, merged attributes, shipping over policies', () => {
    const d = draft({
      title: 'Channel title', description: 'Channel text', price: { minor: '2500', currency: 'EUR' }, category: 'cat-9', attributes: { size: 'L' }, shipping: 'sp-1', policies: { shipping: 'old', returns: 'r1' },
    } as never)
    assert.equal(d.title, 'Channel title')
    assert.equal(d.description, 'Channel text')
    assert.deepEqual(d.price, { minor: '2500', currency: 'EUR' })
    assert.equal(d.categoryId, 'cat-9')
    assert.deepEqual(d.attributes, { colour: 'red', size: 'L' })
    assert.deepEqual(d.policies, { shipping: 'sp-1', returns: 'r1' })
  })

  test('no price anywhere is price_missing; a channel price fills it', () => {
    const none = buildDraft({ productId: 'p', sku: 'P-1', payload: buildListingPayload({ ...content, price: null }, {}), manifest, available: 1, media: [] })
    assert.deepEqual(none, { ok: false, code: 'price_missing' })
    const d = buildDraft({ productId: 'p', sku: 'P-1', payload: buildListingPayload({ ...content, price: null }, { price: { minor: '500', currency: 'EUR' } } as never), manifest, available: 1, media: [] })
    assert.equal(d.ok, true)
  })
})
