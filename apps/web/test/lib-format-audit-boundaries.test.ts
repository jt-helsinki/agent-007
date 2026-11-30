// Mutation-testing additions (task C10): exact output of the pure formatting and audit-text helpers (fixed locale and zone, no database).
import { describe, expect, it } from 'vitest'
import { actionLabel, actorLabel, auditFieldLabel, describeAudit, formatAuditValue } from '../src/lib/audit'
import { browserLocale, formatBytes, formatCount, formatDate, formatDateTime, formatPrice, moneyInputText } from '../src/lib/format'

describe('format', () => {
  it('prices: locale currency format from the exact decimal, a dash for nothing or garbage, plain text for unknown currencies', () => {
    expect(formatPrice({ minor: '1999', currency: 'EUR' }, 'en-US')).toBe('€19.99')
    expect(formatPrice({ minor: '0', currency: 'EUR' }, 'en-US')).toBe('€0.00')
    expect(formatPrice({ minor: '500', currency: 'JPY' }, 'en-US')).toBe('¥500')
    expect(formatPrice({ minor: '-250', currency: 'USD' }, 'en-US')).toBe('-$2.50')
    expect(formatPrice({ minor: '1999', currency: 'EUR' }, 'de-DE')).toMatch(/19,99\s€/)
    expect(formatPrice(null, 'en-US')).toBe('—')
    expect(formatPrice(undefined, 'en-US')).toBe('—')
    expect(formatPrice({ minor: 'x', currency: 'EUR' }, 'en-US')).toBe('—')
    expect(formatPrice({ minor: '1', currency: 'ZZZ' } as never, 'en-US')).toBe('—')
    expect(formatPrice({ minor: '123456789012345678', currency: 'EUR' }, 'en-US')).toBe('€1,234,567,890,123,456.78')
  })
  it('money input text is the plain decimal, empty when there is none or it is invalid', () => {
    expect(moneyInputText({ minor: '1250', currency: 'EUR' })).toBe('12.50')
    expect(moneyInputText({ minor: '5', currency: 'EUR' })).toBe('0.05')
    expect(moneyInputText({ minor: '500', currency: 'JPY' })).toBe('500')
    expect(moneyInputText(null)).toBe('')
    expect(moneyInputText(undefined)).toBe('')
    expect(moneyInputText({ minor: 'x', currency: 'EUR' })).toBe('')
  })
  it('dates: medium style in the given zone, a dash for an invalid date, a bad zone falls back', () => {
    const iso = '2026-03-04T23:30:00.000Z'
    expect(formatDateTime(iso, 'en-US', 'UTC')).toBe('Mar 4, 2026, 11:30 PM')
    expect(formatDateTime(iso, 'en-US', 'Europe/Helsinki')).toBe('Mar 5, 2026, 1:30 AM')
    expect(formatDate(iso, 'en-US', 'UTC')).toBe('Mar 4, 2026')
    expect(formatDate(iso, 'en-US', 'Europe/Helsinki')).toBe('Mar 5, 2026')
    expect(formatDateTime('nope', 'en-US')).toBe('—')
    expect(formatDate('nope', 'en-US')).toBe('—')
    expect(formatDateTime(iso, 'en-US', 'Not/AZone')).toMatch(/^Mar [45], 2026, /)
    expect(formatDate(iso, 'en-US', 'Not/AZone')).toMatch(/^Mar [45], 2026$/)
    expect(formatDateTime(iso, 'en-US', null)).toMatch(/2026/)
  })
  it('counts and byte sizes', () => {
    expect(formatCount(1234567, 'en-US')).toBe('1,234,567')
    expect(formatCount(1234567, 'de-DE')).toBe('1.234.567')
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('2 KB')
    expect(formatBytes(1024 * 1024 - 1)).toBe('1024 KB')
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB')
    expect(formatBytes(5.25 * 1024 * 1024)).toBe('5.3 MB')
  })
  it('the browser locale falls back to en', () => {
    expect(typeof browserLocale()).toBe('string')
    expect(browserLocale().length).toBeGreaterThan(0)
  })
})

describe('audit texts', () => {
  const entry = (action: string, change: unknown, actor: object = { type: 'user', name: 'Ann' }) => ({ id: 'x', occurredAt: '2026-01-01T00:00:00.000Z', action, change, correlationId: null, actor }) as never
  it('labels every known action and field, and tidies unknown ones', () => {
    const labels: Record<string, string> = {
      'product.create': 'Product created', 'product.update': 'Details edited', 'product.image.add': 'Photo added', 'product.image.delete': 'Photo removed',
      'product.image.reorder': 'Photos reordered', 'product.image.set_primary': 'Primary photo changed', 'product.ai.apply': 'AI suggestion applied',
      'product.ai.dismiss': 'AI suggestion dismissed', 'product.ai.regenerate_requested': 'New AI suggestion requested', 'product.ai.regenerate_withdrawn': 'New AI suggestion request withdrawn',
    }
    for (const [a, l] of Object.entries(labels)) expect(actionLabel(a)).toBe(l)
    expect(actionLabel('listing.sync_failed')).toBe('listing sync failed')
    const fields: Record<string, string> = {
      originalTitle: 'Original title', title: 'Title', description: 'Description', keywords: 'Keywords', category: 'Category', condition: 'Condition', attributes: 'Attributes',
      cost: 'Cost', defaultPrice: 'Price', currency: 'Currency', location: 'Location', initialStock: 'Initial stock', sku: 'SKU',
    }
    for (const [f, l] of Object.entries(fields)) expect(auditFieldLabel(f)).toBe(l)
    expect(auditFieldLabel('other')).toBe('other')
  })
  it('values: empty, money, lists, objects and scalars', () => {
    for (const empty of [null, undefined, '', []]) expect(formatAuditValue(empty as never, 'en-US')).toBe('(empty)')
    expect(formatAuditValue({ minor: '1999', currency: 'EUR' }, 'en-US')).toBe('€19.99')
    expect(formatAuditValue(['a', 'b', { minor: '100', currency: 'USD' }] as never, 'en-US')).toBe('a, b, $1.00')
    expect(formatAuditValue({ a: 1 } as never)).toBe('{"a":1}')
    expect(formatAuditValue({ minor: 5, currency: 'EUR' } as never)).toBe('{"minor":5,"currency":"EUR"}')
    expect(formatAuditValue(0)).toBe('0')
    expect(formatAuditValue(false)).toBe('false')
    expect(formatAuditValue('text')).toBe('text')
  })
  it('an update shows each field before and after, the version steps, and the AI source', () => {
    const d = describeAudit(entry('product.update', { fields: { title: { from: 'A', to: 'B' }, defaultPrice: { from: { minor: '100', currency: 'EUR' }, to: null }, odd: null }, versionFrom: 2, versionTo: 3 }), 'en-US')
    expect(d).toEqual({
      title: 'Details edited',
      details: [{ label: 'Title', from: 'A', to: 'B' }, { label: 'Price', from: '€1.00', to: '(empty)' }, { label: 'odd', from: '(empty)', to: '(empty)' }],
      versionText: 'Version 2 to 3',
    })
    expect(describeAudit(entry('product.update', { source: 'ai', fields: {} }), 'en-US').title).toBe('Details edited from an AI suggestion')
    expect(describeAudit(entry('product.update', { source: 'ui', fields: {} }), 'en-US').title).toBe('Details edited')
    expect(describeAudit(entry('product.update', { fields: { title: { from: 'A', to: 'B' } }, versionFrom: '2', versionTo: 3 }), 'en-US').versionText).toBeUndefined()
    expect(describeAudit(entry('product.update', { fields: [] }), 'en-US').details).toEqual([])
    expect(describeAudit(entry('product.update', null), 'en-US')).toEqual({ title: 'Details edited', details: [], versionText: undefined })
    expect(describeAudit(entry('product.update', { fields: 'x' }), 'en-US').details).toEqual([])
  })
  it('a creation lists the filled fields only, never the status', () => {
    const d = describeAudit(entry('product.create', { sku: 'P-1', title: null, description: '', keywords: [], attributes: {}, status: 'UNLISTED', cost: { minor: '250', currency: 'EUR' }, currency: 'EUR', initialStock: 0 }), 'en-US')
    expect(d.details).toEqual([{ label: 'SKU', to: 'P-1' }, { label: 'Cost', to: '€2.50' }, { label: 'Currency', to: 'EUR' }, { label: 'Initial stock', to: '0' }])
    expect(d.versionText).toBeUndefined()
    expect(describeAudit(entry('product.create', { keywords: ['a'], attributes: { k: 1 } }), 'en-US').details).toEqual([{ label: 'Keywords', to: 'a' }, { label: 'Attributes', to: '{"k":1}' }])
  })
  it('photo events describe size, position, primary and failures', () => {
    expect(describeAudit(entry('product.image.add', { mime: 'image/jpeg', bytes: 2048, position: 0, primary: true, derivatives: 'failed' })).details).toEqual([
      { label: 'Photo', text: 'image/jpeg, 2 KB, added at position 1, set as primary (thumbnails could not be made)' },
    ])
    expect(describeAudit(entry('product.image.add', { bytes: 10, position: 2 })).details).toEqual([{ label: 'Photo', text: 'image, 1 KB, added at position 3' }])
    expect(describeAudit(entry('product.image.add', {})).details).toEqual([{ label: 'Photo', text: 'image, added' }])
    expect(describeAudit(entry('product.image.delete', { wasPrimary: true })).details).toEqual([{ label: 'Photo', text: 'removed (it was the primary photo); the original file was kept' }])
    expect(describeAudit(entry('product.image.delete', {})).details).toEqual([{ label: 'Photo', text: 'removed; the original file was kept' }])
    expect(describeAudit(entry('product.image.reorder', { after: ['a', 'b', 'c'] })).details).toEqual([{ label: 'Photos', text: '3 photos in a new order' }])
    expect(describeAudit(entry('product.image.reorder', {})).details).toEqual([{ label: 'Photos', text: 'new order' }])
    expect(describeAudit(entry('product.image.set_primary', {})).details).toEqual([{ label: 'Primary photo', text: 'changed' }])
  })
  it('AI events', () => {
    expect(describeAudit(entry('product.ai.apply', { fields: ['title', 'keywords'], replacedStale: ['title'] })).details).toEqual([
      { label: 'Fields applied', text: 'Title, Keywords' }, { label: 'Replaced your edit of', text: 'Title' },
    ])
    expect(describeAudit(entry('product.ai.apply', {})).details).toEqual([{ label: 'Fields applied', text: 'none' }])
    expect(describeAudit(entry('product.ai.apply', { fields: ['title'], replacedStale: [] })).details).toHaveLength(1)
    expect(describeAudit(entry('product.ai.dismiss', {})).details).toEqual([{ label: 'Suggestion', text: 'dismissed; nothing was applied' }])
    expect(describeAudit(entry('product.ai.regenerate_requested', {})).details).toEqual([{ label: 'Request', text: 'recorded; nothing runs until AI generation is switched on' }])
    expect(describeAudit(entry('product.ai.regenerate_withdrawn', {})).details).toEqual([{ label: 'Request', text: 'withdrawn' }])
    expect(describeAudit(entry('something.else', {})).details).toEqual([])
  })
  it('actors', () => {
    expect(actorLabel({ type: 'user', name: 'Ann' } as never)).toBe('Ann')
    expect(actorLabel({ type: 'user', name: null } as never)).toBe('You')
    expect(actorLabel({ type: 'worker', name: null } as never)).toBe('Background worker')
    expect(actorLabel({ type: 'system', name: null } as never)).toBe('System')
    expect(actorLabel({ type: 'system', name: 'Cron' } as never)).toBe('Cron')
  })
})
