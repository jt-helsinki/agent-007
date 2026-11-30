// Mutation-testing additions (task C10): exact comparison shapes, merge limits and the selection patch of the AI suggestion rules.
import { describe, expect, it } from 'vitest'
import {
  compareSuggestion, mergeAttributes, mergeKeywords, selectFields, SUGGESTION_FIELD_LABELS, SUGGESTION_LIMITS, type CurrentValues, type FieldComparison,
} from '../src/index.ts'

const current = (over: Partial<CurrentValues> = {}): CurrentValues => ({
  title: 'Old', description: null, category: 'Homeware', condition: null, keywords: ['brass'], attributes: { colour: 'gold' }, ...over,
})
const field = (list: FieldComparison[], name: string) => list.find((c) => c.field === name)!

describe('compareSuggestion shapes', () => {
  it('a text field has empty added, changed and unknown and carries the trimmed note', () => {
    const list = compareSuggestion(current(), { title: ' New ', uncertainty: { title: '  unsure  ' } })
    expect(field(list, 'title')).toEqual({
      field: 'title', changedSince: false, note: 'unsure', status: 'replaces', current: 'Old', suggested: 'New', after: 'New', added: [], changed: [], unknown: [],
    })
    expect(field(list, 'category').note).toBeNull()
    expect(field(compareSuggestion(current(), { title: 'X', uncertainty: { title: '   ' } }), 'title').note).toBeNull()
  })
  it('unavailable and same keep the current value as the result', () => {
    const list = compareSuggestion(current(), { category: 'Homeware', description: '  ' })
    expect(field(list, 'category')).toMatchObject({ status: 'same', current: 'Homeware', after: 'Homeware', suggested: 'Homeware' })
    expect(field(list, 'description')).toMatchObject({ status: 'unavailable', current: null, after: null, suggested: null })
  })
  it('a field that is the same keeps the stored value as it is, whitespace included', () => {
    const c = field(compareSuggestion(current({ title: '  Old  ' }), { title: 'Old' }), 'title')
    expect(c).toMatchObject({ status: 'same', current: '  Old  ', after: '  Old  ', suggested: 'Old' })
  })
  it('a replace or add result is the suggestion; a stale one too', () => {
    const list = compareSuggestion(current(), { title: 'New', condition: 'Used' }, new Set(['title']))
    expect(field(list, 'title')).toMatchObject({ status: 'stale', after: 'New', changedSince: true })
    expect(field(list, 'condition')).toMatchObject({ status: 'adds', after: 'Used', changedSince: false })
  })
  it('keywords report the current list (a copy), the trimmed suggestion and the merge', () => {
    const cur = current()
    const c = field(compareSuggestion(cur, { keywords: [' candle ', 'brass', '  '] }), 'keywords')
    expect(c).toMatchObject({ status: 'adds', current: ['brass'], suggested: ['candle', 'brass'], after: ['brass', 'candle'], added: ['candle'], changed: [], unknown: [] })
    expect(c.current).not.toBe(cur.keywords)
    const none = field(compareSuggestion(cur, { keywords: ['  ', ''] }), 'keywords')
    expect(none).toMatchObject({ status: 'unavailable', suggested: null, current: ['brass'], after: ['brass'] })
    expect(field(compareSuggestion(cur, { keywords: [] }), 'keywords').suggested).toBeNull()
    expect(field(compareSuggestion(cur, { keywords: null }), 'keywords').status).toBe('unavailable')
  })
  it('attributes report the current map (a copy), the usable suggestion, the unknown names and the merge', () => {
    const cur = current()
    const c = field(compareSuggestion(cur, { attributes: { colour: 'silver', size: 'L', age: null, bad: 1.5, __proto__: 'x', constructor: 'y' } as never }), 'attributes')
    expect(c).toMatchObject({
      status: 'replaces', current: { colour: 'gold' }, suggested: { colour: 'silver', size: 'L' }, after: { colour: 'silver', size: 'L' }, added: ['size'], changed: ['colour'], unknown: ['age'],
    })
    expect(c.current).not.toBe(cur.attributes)
    const none = field(compareSuggestion(cur, { attributes: { age: null } }), 'attributes')
    expect(none).toMatchObject({ status: 'unavailable', suggested: null, unknown: ['age'], current: { colour: 'gold' }, after: { colour: 'gold' } })
    expect(field(compareSuggestion(cur, { attributes: { colour: 'gold' } }), 'attributes')).toMatchObject({ status: 'same', suggested: { colour: 'gold' } })
    expect(field(compareSuggestion(cur, { attributes: { size: 'L' } }), 'attributes').status).toBe('adds')
  })
})

describe('mergeKeywords', () => {
  it('trims, skips blanks and duplicates and stops at the limit', () => {
    expect(mergeKeywords([], [' a ', 'a', '', '  ', 'b'])).toEqual({ after: ['a', 'b'], added: ['a', 'b'] })
    expect(mergeKeywords(['a'], ['b', 'c'], 2)).toEqual({ after: ['a', 'b'], added: ['b'] })
    expect(mergeKeywords(['a', 'b'], ['c'], 2)).toEqual({ after: ['a', 'b'], added: [] })
  })
  it('the default limit is the product limit', () => {
    const many = Array.from({ length: SUGGESTION_LIMITS.keywords }, (_, i) => `k${i}`)
    expect(mergeKeywords(many, ['extra']).added).toEqual([])
    expect(mergeKeywords(many.slice(1), ['extra']).added).toEqual(['extra'])
  })
})

describe('mergeAttributes', () => {
  it('compares an existing value by its JSON form: equal is skipped, different is changed', () => {
    expect(mergeAttributes({ n: 5, b: true, s: 'x' }, { n: 5, b: true, s: 'x' })).toEqual({ after: { n: 5, b: true, s: 'x' }, added: [], changed: [] })
    expect(mergeAttributes({ n: 5 }, { n: 6 })).toEqual({ after: { n: 6 }, added: [], changed: ['n'] })
    expect(mergeAttributes({ n: 1 }, { n: '1' })).toEqual({ after: { n: '1' }, added: [], changed: ['n'] })
    expect(mergeAttributes({ n: { deep: 1 } }, { n: 'x' }).changed).toEqual(['n'])
  })
  it('skips null, unsafe numbers and prototype keys', () => {
    const merged = mergeAttributes({}, JSON.parse('{"a":null,"b":1.5,"c":9007199254740993,"__proto__":"x","constructor":"y","prototype":"z","ok":2}') as never)
    expect(merged.added).toEqual(['ok'])
    expect(Object.keys(merged.after)).toEqual(['ok'])
  })
  it('writes ordinary, enumerable, writable, configurable properties', () => {
    const { after } = mergeAttributes({}, { k: 'v' })
    expect(Object.getOwnPropertyDescriptor(after, 'k')).toEqual({ value: 'v', enumerable: true, writable: true, configurable: true })
  })
  it('enforces the key and size limits (the size limit is inclusive)', () => {
    expect(mergeAttributes({}, { a: 'x' }, { keys: 5, bytes: 9 }).added).toEqual(['a']) // {"a":"x"} is exactly 9
    expect(mergeAttributes({}, { a: 'x' }, { keys: 5, bytes: 8 }).added).toEqual([])
    expect(mergeAttributes({ a: 1 }, { b: 2 }, { keys: 1, bytes: 100 }).added).toEqual([])
    expect(mergeAttributes({ a: 1 }, { a: 2 }, { keys: 1, bytes: 100 }).changed).toEqual(['a']) // an existing key never counts against the key limit
    expect(mergeAttributes({ a: 1 }, { b: 2 }, { keys: 2, bytes: 100 }).added).toEqual(['b'])
  })
  it('uses the product limits by default', () => {
    const full = Object.fromEntries(Array.from({ length: SUGGESTION_LIMITS.attributeKeys }, (_, i) => [`k${i}`, 1]))
    expect(mergeAttributes(full, { extra: 1 }).added).toEqual([])
    expect(mergeAttributes({}, { big: 'x'.repeat(SUGGESTION_LIMITS.attributeBytes) }).added).toEqual([])
    expect(mergeAttributes({}, { big: 'x'.repeat(SUGGESTION_LIMITS.attributeBytes - 20) }).added).toEqual(['big'])
  })
})

describe('selectFields', () => {
  const comparisons = compareSuggestion(current(), { title: 'New', category: 'Homeware', keywords: ['candle'], attributes: { size: 'L' }, condition: 'Used' }, new Set(['condition']))
  it('refuses an empty selection with no fields', () => {
    expect(selectFields(comparisons, [])).toEqual({ ok: false, reason: 'nothing_selected', fields: [] })
  })
  it('refuses a field that is unavailable or absent from the comparison without throwing', () => {
    expect(selectFields(comparisons, ['description'])).toEqual({ ok: false, reason: 'field_not_suggested', fields: ['description'] })
    expect(selectFields([], ['title'])).toEqual({ ok: false, reason: 'field_not_suggested', fields: ['title'] })
  })
  it('a stale field needs confirmation; confirming another field does not help', () => {
    expect(selectFields(comparisons, ['condition'])).toEqual({ ok: false, reason: 'stale_unconfirmed', fields: ['condition'] })
    expect(selectFields(comparisons, ['condition'], ['title'])).toMatchObject({ ok: false, reason: 'stale_unconfirmed' })
    expect(selectFields(comparisons, ['condition'], ['condition'])).toEqual({ ok: true, patch: { condition: 'Used' }, apply: ['condition'], skipped: [] })
  })
  it('builds the patch per field type and skips matching fields, in field order', () => {
    expect(selectFields(comparisons, ['attributes', 'keywords', 'category', 'title'])).toEqual({
      ok: true,
      patch: { title: 'New', keywords: ['brass', 'candle'], attributes: { colour: 'gold', size: 'L' } },
      apply: ['title', 'keywords', 'attributes'],
      skipped: ['category'],
    })
  })
})

describe('labels', () => {
  it('has one label per field', () => {
    expect(SUGGESTION_FIELD_LABELS).toEqual({ title: 'Title', description: 'Description', category: 'Category', condition: 'Condition', keywords: 'Keywords', attributes: 'Attributes' })
  })
})
