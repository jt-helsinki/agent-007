import { describe, expect, it } from 'vitest'
import type { ProductDto } from '../../src/server/product-dto'
import {
  buildPatch, changedFields, CURRENCY_CODES, describeConflicts, emptyForm, formFromProduct, previewEditImpact, priceExample, rebaseDraft, validateCreateForm, withCurrency, type ProductFormValues,
} from '../../src/lib/product-form'
import { CURRENCY_EXPONENTS } from '@marketplace/domain'

const product = (over: Partial<ProductDto> = {}): ProductDto => ({
  id: '00000000-0000-4000-8000-000000000001', sku: 'P-1', originalTitle: 'Brass holder', title: null, description: null, keywords: ['brass'],
  category: 'Homeware', condition: 'Used', attributes: {}, cost: null, defaultPrice: { minor: '3500', currency: 'EUR' }, currency: 'EUR',
  location: null, onHand: 1, reserved: 0, available: 1, status: 'UNLISTED', reviewStatus: 'draft', archivedAt: null, version: 1,
  createdAt: '2026-11-28T10:00:00.000Z', updatedAt: '2026-11-28T10:00:00.000Z', ...over,
})

describe('create form validation (matches the server schema)', () => {
  const valid = (over: Partial<ProductFormValues> = {}): ProductFormValues => ({ ...emptyForm('EUR'), originalTitle: 'Lamp', defaultPrice: '65.00', ...over })

  it('requires an original title and a currency: no default is invented', () => {
    const result = validateCreateForm(emptyForm(null))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.originalTitle).toBeTruthy()
      expect(result.errors.currency).toBeTruthy()
    }
  })

  it('turns the amount into the wire money shape with exact minor units', () => {
    const result = validateCreateForm(valid({ defaultPrice: '65.5' }))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.input.defaultPrice).toEqual({ minor: '6550', currency: 'EUR' })
  })

  it('rejects amounts with too many decimals for the currency and floats with separators', () => {
    expect(validateCreateForm(valid({ defaultPrice: '1.234' })).ok).toBe(false)
    const jpy = validateCreateForm(valid({ currency: 'JPY', defaultPrice: '500.5' }))
    expect(!jpy.ok && jpy.errors.defaultPrice).toMatch(/no decimal places/)
    const grouped = validateCreateForm(valid({ defaultPrice: '1,200' }))
    expect(!grouped.ok && grouped.errors.defaultPrice).toMatch(/Enter an amount/)
  })

  it('checks the initial stock range and whole numbers', () => {
    expect(validateCreateForm(valid({ initialStock: '1.5' })).ok).toBe(false)
    expect(validateCreateForm(valid({ initialStock: '1000001' })).ok).toBe(false)
    expect(validateCreateForm(valid({ initialStock: '0' })).ok).toBe(true)
  })

  it('refuses an invalid SKU before it is sent', () => {
    const result = validateCreateForm(valid({ sku: '-bad' }))
    expect(!result.ok && result.errors.sku).toBeTruthy()
  })
})

describe('edit form: patch holds only changed fields', () => {
  it('sends just the changed field and the version', () => {
    const base = product()
    const draft = { ...formFromProduct(base), title: 'Brass candle holder' }
    const built = buildPatch(base, draft)
    expect(built.ok && built.patch).toEqual({ title: 'Brass candle holder' })
  })

  it('a currency change sends the amounts with it, and clears them in the form (never converted)', () => {
    const base = product()
    const values = withCurrency(formFromProduct(base), formFromProduct(base), 'USD')
    expect(values.defaultPrice).toBe('')
    const built = buildPatch(base, { ...values, defaultPrice: '40.00' })
    // cost was empty in the base, so it is sent as null (cleared for the new currency), never converted
    expect(built.ok && built.patch).toEqual({ currency: 'USD', defaultPrice: { minor: '4000', currency: 'USD' }, cost: null })
  })

  it('classifies the edit with the domain rule (material versus non-material)', () => {
    expect(previewEditImpact(['title']).kind).toBe('material')
    expect(previewEditImpact(['location']).kind).toBe('non_material')
    expect(previewEditImpact([]).kind).toBe('none')
  })

  it('an empty keyword list and blank text are not changes', () => {
    const base = formFromProduct(product({ keywords: [], category: null }))
    expect(changedFields(base, { ...base, category: '   ', keywords: '' })).toEqual([])
  })
})

describe('save conflict flow', () => {
  const base = formFromProduct(product())
  // I changed the title; someone else changed the price and the title (same field: both sides).
  const mine: ProductFormValues = { ...base, title: 'My title', description: 'My description' }
  const latest: ProductFormValues = { ...base, title: 'Their title', defaultPrice: '40.00' }

  it('lists every differing field and marks fields changed on both sides', () => {
    const conflicts = describeConflicts(base, mine, latest)
    expect(conflicts.map((c) => c.field).sort()).toEqual(['defaultPrice', 'description', 'title'].sort())
    expect(conflicts.find((c) => c.field === 'title')?.bothChanged).toBe(true)
    expect(conflicts.find((c) => c.field === 'defaultPrice')?.bothChanged).toBe(false)
  })

  it('keep-my-changes rebases: my edits stay, untouched fields take the latest value, nothing is silently lost', () => {
    const rebased = rebaseDraft(base, mine, latest)
    expect(rebased.title).toBe('My title')
    expect(rebased.description).toBe('My description')
    expect(rebased.defaultPrice).toBe('40.00')
  })
})

describe('add-form to edit-form round trip', () => {
  it('reads the stored money back as plain text', () => {
    expect(formFromProduct(product()).defaultPrice).toBe('35.00')
  })
})

describe('price example uses the domain exact decimal places', () => {
  it('every CURRENCY_CODES entry: the example has exactly the currency minor-unit decimals (CURRENCY_EXPONENTS, not a display convention)', () => {
    // Note: Intl's CLDR display convention for HUF shows 0 fraction digits, but ISO 4217 (and our exact minor-unit storage) uses 2;
    // the example intentionally follows the domain's exponent, which is what the stored amount actually has.
    for (const code of CURRENCY_CODES) {
      const example = priceExample(code)
      const decimals = example.includes('.') ? example.split('.')[1]!.length : 0
      expect(decimals, code).toBe(CURRENCY_EXPONENTS[code])
    }
  })
})
