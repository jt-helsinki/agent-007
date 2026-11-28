import { describe, expect, it } from 'vitest'
import { readThemePreference, resolveTheme, THEME_KEY, writeThemePreference } from '../../src/lib/theme'
import { recallProductsSearch, rememberProductsSearch } from '../../src/lib/list-memory'
import { messageForCode, publicMessage } from '../../src/lib/messages'
import { formatPrice } from '../../src/lib/format'
import { precheckFile } from '../../src/lib/upload'
import { describeAudit } from '../../src/lib/audit'
import type { ProductAuditEntryDto } from '../../src/server/product-dto'

function memory(options: { throwOnGet?: boolean; throwOnSet?: boolean; value?: string } = {}) {
  const data = new Map<string, string>(options.value ? [[THEME_KEY, options.value]] : [])
  return {
    getItem: (key: string) => {
      if (options.throwOnGet) throw new Error('SecurityError')
      return data.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      if (options.throwOnSet) throw new Error('QuotaExceededError')
      data.set(key, value)
    },
    data,
  }
}

describe('theme preference storage', () => {
  it('defaults to the system setting when nothing valid is stored', () => {
    expect(readThemePreference(memory())).toBe('system')
    expect(readThemePreference(memory({ value: 'purple' }))).toBe('system')
  })

  it('reads a stored choice', () => {
    expect(readThemePreference(memory({ value: 'dark' }))).toBe('dark')
  })

  it('does not throw when storage is blocked (reads fall back to system, writes report failure)', () => {
    expect(readThemePreference(memory({ throwOnGet: true }))).toBe('system')
    expect(writeThemePreference('light', memory({ throwOnSet: true }))).toBe(false)
    expect(readThemePreference(undefined)).toBe('system')
    expect(writeThemePreference('light', undefined)).toBe(false)
  })

  it('stores the choice when storage works', () => {
    const store = memory()
    expect(writeThemePreference('light', store)).toBe(true)
    expect(store.data.get(THEME_KEY)).toBe('light')
  })

  it('resolves system to the OS setting', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
    expect(resolveTheme('light', true)).toBe('light')
  })
})

describe('products list memory (back link keeps filters)', () => {
  it('remembers and recalls the search, and survives storage failure', () => {
    const store = new Map<string, string>()
    const fake = { setItem: (k: string, v: string) => void store.set(k, v), getItem: (k: string) => store.get(k) ?? null }
    rememberProductsSearch({ view: 'sold', q: 'brass', page: 2 }, fake)
    expect(recallProductsSearch(fake)).toEqual({ view: 'sold', q: 'brass', page: 2 })
    expect(() => rememberProductsSearch({}, { setItem: () => { throw new Error('full') } })).not.toThrow()
    expect(recallProductsSearch({ getItem: () => '{broken' })).toEqual({})
  })
})

describe('public messages', () => {
  it('shows the stable wording for known codes and never raw text', () => {
    expect(messageForCode('sku_taken')).toMatch(/already used/)
    expect(publicMessage(new Error('SELECT * FROM products where password=secret'))).not.toMatch(/SELECT|secret/)
    expect(publicMessage(new Error('busy'))).toMatch(/processed/)
    expect(publicMessage(new TypeError('Failed to fetch'))).toMatch(/Could not reach/)
  })
})

describe('money and upload helpers', () => {
  it('formats money from minor units with the locale and currency, without floats', () => {
    expect(formatPrice({ minor: '3500', currency: 'EUR' }, 'en-GB')).toBe('€35.00')
    expect(formatPrice({ minor: '123456789012345678', currency: 'EUR' }, 'en-GB')).toContain('1,234,567,890,123,456.78')
    expect(formatPrice(null)).toBe('—')
  })

  it('pre-checks files before upload (the server still decides by the bytes)', () => {
    expect(precheckFile({ size: 0, type: 'image/png' })?.code).toBe('image_empty')
    expect(precheckFile({ size: 10, type: 'image/gif' })?.code).toBe('image_unsupported_type')
    expect(precheckFile({ size: 10, type: 'image/webp' })).toBeNull()
  })
})

describe('audit history text', () => {
  const entry = (action: string, change: object): ProductAuditEntryDto => ({
    id: '1', occurredAt: '2026-11-28T10:00:00.000Z', actor: { type: 'user', userId: 'u', name: null }, action, change: change as never, correlationId: null,
  })

  it('shows before and after for each changed field, money formatted', () => {
    const out = describeAudit(entry('product.update', { fields: { defaultPrice: { from: { minor: '3500', currency: 'EUR' }, to: { minor: '4000', currency: 'EUR' } } }, versionFrom: 1, versionTo: 2 }), 'en-GB')
    expect(out.title).toBe('Details edited')
    expect(out.details[0]).toMatchObject({ label: 'Price', from: '€35.00', to: '€40.00' })
    expect(out.versionText).toBe('Version 1 to 2')
  })

  it('describes image events without storage paths', () => {
    const out = describeAudit(entry('product.image.delete', { imageId: 'x', wasPrimary: true, filesKept: true }))
    expect(JSON.stringify(out)).not.toMatch(/storage|originals\//)
    expect(out.details[0]?.text).toMatch(/primary/)
  })
})
