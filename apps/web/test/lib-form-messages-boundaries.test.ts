// Mutation-testing additions (task C10): form validation messages, patches, conflicts and the public error sentences (pure, no database).
import { describe, expect, it } from 'vitest'
import {
  buildPatch, changedFields, CURRENCY_CODES, DEFAULT_INITIAL_STOCK, describeConflicts, draftAsText, emptyForm, formFromProduct, materialFields, normalizedField, previewEditImpact,
  priceExample, rebaseDraft, splitKeywords, validateCreateForm, withCurrency, type ProductFormValues,
} from '../src/lib/product-form'
import { errorCode, isRetryableCode, messageForCode, NETWORK_MESSAGE, publicMessage } from '../src/lib/messages'
import { ACCEPTED_MEDIA_TYPES, isVideoFile, MAX_IMAGES, MAX_UPLOAD_MB, MAX_VIDEO_UPLOAD_MB } from '../src/lib/limits'

const form = (over: Partial<ProductFormValues> = {}): ProductFormValues => ({ ...emptyForm('EUR'), originalTitle: 'Lamp', ...over })
const errs = (over: Partial<ProductFormValues>) => {
  const r = validateCreateForm(form(over))
  return r.ok ? {} : r.errors
}
const product = (over: Record<string, unknown> = {}) => ({
  id: 'p', sku: 'P-1', version: 1, originalTitle: 'Lamp', title: 'Brass', description: null, keywords: ['a', 'b'], category: 'Home', condition: null, location: null, currency: 'EUR',
  defaultPrice: { minor: '1250', currency: 'EUR' }, cost: null, ...over,
}) as never

describe('empty and loaded forms', () => {
  it('defaults the currency only to a known code and the stock to one', () => {
    expect(emptyForm('EUR')).toMatchObject({ currency: 'EUR', initialStock: '1', sku: '', defaultPrice: '', cost: '' })
    expect(DEFAULT_INITIAL_STOCK).toBe('1')
    for (const bad of [null, undefined, '', 'XXX', 'eur']) expect(emptyForm(bad).currency).toBe('')
    expect(CURRENCY_CODES).toContain('EUR')
  })
  it('loads a product as text, with nulls empty and keywords joined', () => {
    expect(formFromProduct(product())).toEqual({
      sku: 'P-1', originalTitle: 'Lamp', title: 'Brass', description: '', keywords: 'a, b', category: 'Home', condition: '', location: '', currency: 'EUR', defaultPrice: '12.50', cost: '', initialStock: '',
    })
  })
  it('keywords are split, trimmed and de-duplicated; fields compare in normal form', () => {
    expect(splitKeywords(' a, b ,a,, ,c')).toEqual(['a', 'b', 'c'])
    expect(splitKeywords('')).toEqual([])
    expect(normalizedField('keywords', 'b, a, b')).toBe('b\u0000a')
    expect(normalizedField('title', '  x ')).toBe('x')
    expect(changedFields(form({ title: 'a' }), form({ title: ' a ' }))).toEqual([])
    expect(changedFields(form({ keywords: 'a,b' }), form({ keywords: 'b,a' }))).toEqual(['keywords'])
    expect(changedFields(form(), form({ title: 'x', cost: '1' }))).toEqual(['title', 'cost'])
  })
})

describe('create validation', () => {
  it('accepts a complete form and builds the server input', () => {
    const r = validateCreateForm(form({ title: ' T ', sku: 'MY-1', defaultPrice: '12.50', cost: '3', keywords: 'a, a, b', initialStock: '0', category: 'C', location: '' }))
    expect(r).toEqual({ ok: true, input: { originalTitle: 'Lamp', keywords: ['a', 'b'], sku: 'MY-1', title: ' T ', category: 'C', currency: 'EUR', defaultPrice: { minor: '1250', currency: 'EUR' }, cost: { minor: '300', currency: 'EUR' }, initialStock: 0 } })
  })
  it('names each money problem', () => {
    expect(errs({ currency: '' }).currency).toBe('Choose the currency this product is priced in.')
    expect(errs({ currency: '', defaultPrice: '5' }).defaultPrice).toBe('Choose a currency first.')
    expect(errs({ defaultPrice: 'abc' }).defaultPrice).toBe('Enter an amount such as 12.50 (digits and a decimal point, no currency symbol or thousands separator).')
    expect(errs({ cost: '-1' }).cost).toBe('The amount cannot be negative.')
    expect(errs({ defaultPrice: '99999999999999999999.99' }).defaultPrice).toMatch(/too large|Enter an amount/)
    expect(errs({ defaultPrice: '1.234' }).defaultPrice).toBe('EUR allows 2 decimal places.')
    expect(errs({ currency: 'JPY', defaultPrice: '1.5' }).defaultPrice).toBe('JPY has no decimal places.')
    expect(errs({ currency: 'KWD', cost: '1.2345' }).cost).toBe('KWD allows 3 decimal places.')
    expect(errs({ defaultPrice: '   ' }).defaultPrice).toBeUndefined()
  })
  it('stock must be a whole number from 0 to 1,000,000', () => {
    expect(errs({ initialStock: '' }).initialStock).toBe('Enter the number of units in stock (0 is allowed).')
    expect(errs({ initialStock: '  ' }).initialStock).toBe('Enter the number of units in stock (0 is allowed).')
    for (const bad of ['-1', '1.5', 'x', '1e3', '1000001']) expect(errs({ initialStock: bad }).initialStock, bad).toBe('Enter a whole number from 0 to 1,000,000.')
    for (const ok of ['0', '1000000', ' 5 ']) expect(errs({ initialStock: ok }).initialStock, ok).toBeUndefined()
  })
  it('maps the server schema problems to inline sentences', () => {
    expect(errs({ originalTitle: '   ' }).originalTitle).toBe('Enter the title as you know the item.')
    expect(errs({ originalTitle: 'x'.repeat(201) }).originalTitle).toBe('Use at most 200 characters.')
    expect(errs({ description: 'x'.repeat(10_001) }).description).toBe('Use at most 10,000 characters.')
    expect(errs({ category: 'x'.repeat(101) }).category).toBe('Use at most 100 characters.')
    expect(errs({ condition: 'x'.repeat(61) }).condition).toBe('Use at most 60 characters.')
    expect(errs({ location: 'x'.repeat(101) }).location).toBe('Use at most 100 characters.')
    expect(errs({ sku: '-bad' }).sku).toBe('Start with a letter or digit, then use letters, digits, dot, dash or underscore (at most 64 characters).')
    // Observed wording: the schema's own maximum is reused for the keyword list and for one keyword.
    expect(errs({ keywords: Array.from({ length: 51 }, (_, i) => `k${i}`).join(',') }).keywords).toBe('Use at most 50 characters.')
    expect(errs({ keywords: 'k'.repeat(61) }).keywords).toBe('Use at most 60 characters.')
  })
})

describe('edit patches', () => {
  it('sends only what changed and nothing when nothing did', () => {
    const base = product()
    const values = formFromProduct(base)
    expect(buildPatch(base, values)).toEqual({ ok: true, patch: {}, changed: [] })
    const r = buildPatch(base, { ...values, title: 'New', keywords: 'b, c', defaultPrice: '20', cost: '1' })
    expect(r).toEqual({ ok: true, changed: ['title', 'keywords', 'defaultPrice', 'cost'], patch: { title: 'New', keywords: ['b', 'c'], defaultPrice: { minor: '2000', currency: 'EUR' }, cost: { minor: '100', currency: 'EUR' } } })
    expect(buildPatch(base, { ...values, defaultPrice: '' })).toMatchObject({ ok: true, patch: { defaultPrice: null } })
  })
  it('a currency change sends both amounts, parsed in the new currency', () => {
    const base = product()
    const values = withCurrency(formFromProduct(base), formFromProduct(base), 'JPY')
    expect(values).toMatchObject({ currency: 'JPY', defaultPrice: '', cost: '' })
    expect(buildPatch(base, values)).toEqual({ ok: true, changed: ['currency', 'defaultPrice'], patch: { currency: 'JPY', defaultPrice: null, cost: null } })
    expect(buildPatch(base, { ...values, defaultPrice: '500' })).toMatchObject({ ok: true, patch: { currency: 'JPY', defaultPrice: { minor: '500', currency: 'JPY' } } })
    expect(buildPatch(base, { ...values, currency: '' })).toMatchObject({ ok: false, errors: { currency: 'Choose a currency.' } })
    expect(withCurrency({ ...values, defaultPrice: '1', cost: '2' }, formFromProduct(base), 'EUR')).toMatchObject({ currency: 'EUR', defaultPrice: '12.50', cost: '' })
  })
  it('reports money and schema problems inline', () => {
    const base = product()
    const values = formFromProduct(base)
    expect(buildPatch(base, { ...values, cost: 'x' })).toMatchObject({ ok: false, errors: { cost: expect.stringContaining('Enter an amount') } })
    expect(buildPatch(base, { ...values, originalTitle: '' })).toMatchObject({ ok: false, errors: { originalTitle: 'Enter the title as you know the item.' } })
    expect(buildPatch(base, { ...values, title: 'x'.repeat(201) })).toMatchObject({ ok: false, errors: { title: 'Use at most 200 characters.' } })
  })
})

describe('conflicts and drafts', () => {
  const base = form({ title: 'A', category: 'C' })
  it('lists the fields where the draft differs from the latest and whether both sides changed them', () => {
    const draft = form({ title: 'Mine', category: 'C', location: 'L' })
    const latest = form({ title: 'Theirs', category: 'C2', location: 'L' })
    expect(describeConflicts(base, draft, latest)).toEqual([
      { field: 'title', label: 'Title', mine: 'Mine', latest: 'Theirs', bothChanged: true },
      { field: 'category', label: 'Category', mine: 'C', latest: 'C2', bothChanged: false },
    ])
    expect(describeConflicts(base, base, base)).toEqual([])
    expect(describeConflicts(base, form({ title: 'x' }), form({ title: ' x ' }))).toEqual([])
  })
  it('rebasing keeps my edits and takes the latest for untouched fields', () => {
    const draft = form({ title: 'Mine', category: 'C' })
    const latest = form({ title: 'Theirs', category: 'C2', location: 'L' })
    expect(rebaseDraft(base, draft, latest)).toMatchObject({ title: 'Mine', category: 'C2', location: 'L' })
  })
  it('copies the draft as text with a marker for empty fields', () => {
    expect(draftAsText(form({ title: 'T' }), ['title', 'category', 'keywords'])).toBe('Title: T\nCategory: (empty)\nKeywords: (empty)')
    expect(draftAsText(form(), [])).toBe('')
  })
  it('previews the approval impact by the domain rule', () => {
    expect(previewEditImpact([])).toEqual({ kind: 'none', invalidatesApproval: false })
    expect(previewEditImpact(['title'])).toEqual({ kind: 'material', invalidatesApproval: true })
    expect(previewEditImpact(['location'])).toEqual({ kind: 'non_material', invalidatesApproval: false })
    expect(previewEditImpact(['bogus' as never])).toEqual({ kind: 'none', invalidatesApproval: false })
    expect(materialFields(['title', 'location', 'cost'])).toEqual(['title'])
  })
  it('the price hint follows the currency decimals', () => {
    expect(priceExample('EUR')).toBe('12.50')
    expect(priceExample('JPY')).toBe('1250')
    expect(priceExample('KWD')).toBe('12.500')
    expect(priceExample('???')).toBe('12.50')
  })
})

describe('public error messages', () => {
  it('maps every known code to its fixed sentence', () => {
    const table: Record<string, RegExp> = {
      unauthenticated: /^Your session has ended/, forbidden_origin: /unexpected address/, not_found: /no longer exists/, sku_taken: /already used/, currency_required: /Choose a currency/,
      currency_mismatch: /Re-enter them/, stock_rejected: /0 to 1,000,000/, image_set_mismatch: /changed elsewhere/, image_in_use: /in use/, video_not_primary: /cover shown in lists/,
      too_many_images: new RegExp(`at most ${MAX_IMAGES} photos`), image_empty: /empty/, image_too_large: new RegExp(`larger than ${MAX_UPLOAD_MB} MB`), image_unsupported_type: /JPEG, PNG and WebP/,
      video_timeout: /stalled/, video_empty: /video file is empty/, video_too_large: /upload limit/, video_unsupported_type: /MP4, MOV and WebM/, image_dimensions_too_large: /12,000/,
      image_truncated: /incomplete/, image_corrupt: /could not be read/, busy: /Another upload/, suggestion_unavailable: /can no longer be applied/, field_not_suggested: /no value/,
      version_conflict: /changed elsewhere/, internal_error: /our side/,
    }
    for (const [code, pattern] of Object.entries(table)) expect(messageForCode(code), code).toMatch(pattern)
    for (const unknown of [undefined, '', 'nope']) expect(messageForCode(unknown)).toBe('Something went wrong. Try again.')
    // Inherited Object.prototype keys are not codes.
    for (const inherited of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) expect(messageForCode(inherited), inherited).toBe('Something went wrong. Try again.')
    expect(NETWORK_MESSAGE).toBe('Could not reach the server. Check the connection and try again.')
  })
  it('error codes come only from short snake_case messages; other errors get generic sentences', () => {
    expect(errorCode(new Error('sku_taken'))).toBe('sku_taken')
    expect(errorCode(new Error('abc'))).toBe('abc')
    for (const bad of ['ab', 'a'.repeat(41), 'Has Space', 'UPPER', 'with-dash', 'sql: select 1']) expect(errorCode(new Error(bad)), bad).toBeUndefined()
    expect(errorCode('sku_taken')).toBeUndefined()
    expect(errorCode(null)).toBeUndefined()
    expect(errorCode(new Error('a'.repeat(40)))).toBe('a'.repeat(40))
    expect(publicMessage(new Error('busy'))).toMatch(/Another upload/)
    expect(publicMessage(new TypeError('Failed to fetch'))).toBe(NETWORK_MESSAGE)
    expect(publicMessage(new Error('Some server text'))).toBe('Something went wrong. Try again.')
    expect(publicMessage('x')).toBe('Something went wrong. Try again.')
    expect(publicMessage(new TypeError('network_down'))).toBe('Something went wrong. Try again.')
  })
  it('only busy, internal errors and unknown failures are worth retrying', () => {
    expect(isRetryableCode('busy')).toBe(true)
    expect(isRetryableCode('internal_error')).toBe(true)
    expect(isRetryableCode(undefined)).toBe(true)
    expect(isRetryableCode('not_found')).toBe(false)
    expect(isRetryableCode('')).toBe(false)
  })
})

describe('upload limits', () => {
  it('picks the video path by type, or by extension when the type is empty or generic', () => {
    expect(MAX_VIDEO_UPLOAD_MB).toBe(200)
    expect(MAX_UPLOAD_MB).toBe(20)
    expect(MAX_IMAGES).toBe(24)
    for (const type of ['video/mp4', 'video/quicktime', 'video/webm']) expect(isVideoFile({ type, name: 'x.bin' })).toBe(true)
    expect(isVideoFile({ type: '', name: 'clip.MOV' })).toBe(true)
    expect(isVideoFile({ type: 'application/octet-stream', name: 'a.webm' })).toBe(true)
    expect(isVideoFile({ type: '', name: 'a.mp4' })).toBe(true)
    expect(isVideoFile({ type: '', name: 'a.jpg' })).toBe(false)
    expect(isVideoFile({ type: '', name: 'noextension' })).toBe(false)
    expect(isVideoFile({ type: 'image/png', name: 'a.mp4' })).toBe(false)
    expect(isVideoFile({ type: 'video/ogg', name: 'a.mp4' })).toBe(false)
    expect(ACCEPTED_MEDIA_TYPES).toEqual(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime', 'video/webm', '.mp4', '.mov', '.webm'])
  })
})
