import { describe, expect, it } from 'vitest'
import { compareSuggestion, mergeAttributes, mergeKeywords, selectFields, SUGGESTION_FIELDS, type CurrentValues, type SuggestionContent, type SuggestionField } from '../src/index.ts'

const current = (over: Partial<CurrentValues> = {}): CurrentValues => ({
  title: null, description: null, category: 'Homeware', condition: null, keywords: ['brass'], attributes: { colour: 'gold' }, ...over,
})
const status = (content: SuggestionContent, cur = current(), since: SuggestionField[] = []) =>
  Object.fromEntries(compareSuggestion(cur, content, new Set(since)).map((c) => [c.field, c.status]))

describe('compareSuggestion', () => {
  it('returns the six fields in a fixed order', () => {
    expect(compareSuggestion(current(), {}).map((c) => c.field)).toEqual([...SUGGESTION_FIELDS])
  })

  it('classifies unavailable, adds, same and replaces for text fields; a blank suggestion is unavailable, never filled in', () => {
    const s = status({ title: 'Brass candle holder', description: '  ', category: 'Homeware', condition: 'Used' }, current({ condition: 'New' }))
    expect(s).toMatchObject({ title: 'adds', description: 'unavailable', category: 'same', condition: 'replaces', keywords: 'unavailable', attributes: 'unavailable' })
  })

  it('treats a whitespace-only current value as empty (adds)', () => {
    expect(status({ title: 'X' }, current({ title: '   ' })).title).toBe('adds')
  })

  it('flags a field edited since the suggestion as stale, unless nothing would change or nothing is suggested', () => {
    const s = status({ title: 'New', category: 'Homeware', description: null, condition: 'Used' }, current({ title: 'Mine', condition: 'New' }), ['title', 'category', 'description', 'condition'])
    expect(s).toMatchObject({ title: 'stale', category: 'same', description: 'unavailable', condition: 'stale' })
  })

  it('keywords are additive: existing ones are kept, duplicates and blanks ignored, all present means same', () => {
    const c = compareSuggestion(current(), { keywords: ['brass', ' candle ', '', 'holder'] }).find((x) => x.field === 'keywords')!
    expect(c.status).toBe('adds')
    expect(c.added).toEqual(['candle', 'holder'])
    expect(c.after).toEqual(['brass', 'candle', 'holder'])
    expect(status({ keywords: ['brass'] }).keywords).toBe('same')
  })

  it('attributes are additive; a different existing value is a replace; unknown (null) and float values are never applied', () => {
    const c = compareSuggestion(current(), { attributes: { colour: 'silver', material: 'brass', age: null, weight: 1.5 as never } }).find((x) => x.field === 'attributes')!
    expect(c.status).toBe('replaces')
    expect(c.added).toEqual(['material'])
    expect(c.changed).toEqual(['colour'])
    expect(c.after).toEqual({ colour: 'silver', material: 'brass' })
    expect(c.suggested).toEqual({ colour: 'silver', material: 'brass' })
    expect(c.unknown).toEqual(['age'])
    expect(status({ attributes: { age: null } }).attributes).toBe('unavailable')
    expect(status({ attributes: { colour: 'gold' } }).attributes).toBe('same')
    expect(status({ attributes: { material: 'brass' } }).attributes).toBe('adds')
  })

  it('carries the model note and never invents a value', () => {
    const c = compareSuggestion(current(), { uncertainty: { condition: 'Back not visible' } }).find((x) => x.field === 'condition')!
    expect(c).toMatchObject({ status: 'unavailable', suggested: null, note: 'Back not visible', after: null })
  })
})

describe('merging limits', () => {
  it('keywords stop at the limit', () => {
    const r = mergeKeywords(['a', 'b'], ['c', 'd', 'e'], 3)
    expect(r).toEqual({ after: ['a', 'b', 'c'], added: ['c'] })
  })
  it('attributes stop at the key and size limits', () => {
    expect(mergeAttributes({ a: '1' }, { b: '2', c: '3' }, { keys: 2, bytes: 1000 })).toMatchObject({ added: ['b'] })
    expect(mergeAttributes({}, { big: 'x'.repeat(50) }, { keys: 10, bytes: 20 }).added).toEqual([])
  })
})

describe('selectFields', () => {
  const cmp = compareSuggestion(
    current({ title: 'Mine', condition: 'New' }),
    { title: 'Suggested', description: 'A description', category: 'Homeware', condition: 'Used', keywords: ['candle'] },
    new Set<SuggestionField>(['condition']),
  )
  // title replaces, description adds, category same, condition stale, keywords adds

  it('builds a patch from the selected fields only', () => {
    const r = selectFields(cmp, ['description', 'keywords'])
    expect(r).toEqual({ ok: true, patch: { description: 'A description', keywords: ['brass', 'candle'] }, apply: ['description', 'keywords'], skipped: [] })
  })
  it('does not include unselected fields', () => {
    const r = selectFields(cmp, ['title'])
    expect(r.ok && Object.keys(r.patch)).toEqual(['title'])
  })
  it('refuses an empty selection and a field the suggestion does not provide', () => {
    expect(selectFields(cmp, [])).toMatchObject({ ok: false, reason: 'nothing_selected' })
    expect(selectFields(cmp, ['attributes'])).toMatchObject({ ok: false, reason: 'field_not_suggested', fields: ['attributes'] })
  })
  it('a stale field needs its own confirmation', () => {
    expect(selectFields(cmp, ['title', 'condition'])).toEqual({ ok: false, reason: 'stale_unconfirmed', fields: ['condition'] })
    expect(selectFields(cmp, ['title', 'condition'], ['description'])).toMatchObject({ ok: false, reason: 'stale_unconfirmed' })
    expect(selectFields(cmp, ['condition'], ['condition'])).toMatchObject({ ok: true, patch: { condition: 'Used' } })
  })
  it('a selected field that already matches is skipped', () => {
    expect(selectFields(cmp, ['category', 'description'])).toMatchObject({ ok: true, apply: ['description'], skipped: ['category'] })
  })
})

import { decideRegeneration, type RegenerationInput } from '../src/index.ts'

describe('decideRegeneration', () => {
  const base: RegenerationInput = { aiEnabled: true, latest: 'succeeded', dismissed: false, inputsChanged: false, requested: false }
  const reason = (over: Partial<RegenerationInput>) => decideRegeneration({ ...base, ...over })
  it('refuses when AI is off, before anything else', () => {
    expect(reason({ aiEnabled: false, latest: 'none' })).toEqual({ allowed: false, reason: 'ai_disabled' })
    expect(reason({ aiEnabled: false, latest: 'pending' }).reason).toBe('ai_disabled')
  })
  it('refuses while a generation runs or a request is open', () => {
    expect(reason({ latest: 'pending' })).toEqual({ allowed: false, reason: 'generation_in_progress' })
    expect(reason({ requested: true, inputsChanged: true })).toEqual({ allowed: false, reason: 'already_requested' })
  })
  it('allows with a stated reason: none, failed, changed inputs', () => {
    expect(reason({ latest: 'none' })).toEqual({ allowed: true, reason: 'no_suggestion' })
    expect(reason({ latest: 'failed' })).toEqual({ allowed: true, reason: 'previous_failed' })
    expect(reason({ dismissed: true, inputsChanged: true })).toEqual({ allowed: true, reason: 'inputs_changed' })
    expect(reason({ inputsChanged: true })).toEqual({ allowed: true, reason: 'inputs_changed' })
  })
  it('refuses a dismissed suggestion while its input is unchanged (the same input has the same stored result)', () => {
    expect(reason({ dismissed: true })).toEqual({ allowed: false, reason: 'dismissed' })
    expect(reason({ dismissed: true, latest: 'failed' })).toEqual({ allowed: true, reason: 'previous_failed' })
  })
  it('reuses the cached suggestion when the inputs are unchanged', () => {
    expect(reason({})).toEqual({ allowed: false, reason: 'unchanged_input' })
  })
})

describe('stale and merge edge cases', () => {
  const cur = { title: null, description: null, category: null, condition: null, keywords: ['brass'], attributes: { colour: 'gold' } } as CurrentValues
  it('keywords and attributes edited since the suggestion are stale (additive or not)', () => {
    const c = compareSuggestion(cur, { keywords: ['candle'], attributes: { material: 'brass' } }, new Set<SuggestionField>(['keywords', 'attributes']))
    expect(c.find((x) => x.field === 'keywords')!.status).toBe('stale')
    expect(c.find((x) => x.field === 'attributes')!.status).toBe('stale')
  })
  it('keyword comparison is case-sensitive, like the product de-duplication', () => {
    expect(mergeKeywords(['Brass'], ['brass'])).toEqual({ after: ['Brass', 'brass'], added: ['brass'] })
  })
  it('names that reach the prototype are never merged, and the result keeps its prototype', () => {
    const hostile = JSON.parse('{"__proto__":"x","constructor":"y","prototype":"z","a":"b"}')
    const r = mergeAttributes({}, hostile)
    expect(r.added).toEqual(['a'])
    expect(Object.getPrototypeOf(r.after)).toBe(Object.prototype)
    expect(Object.keys(r.after)).toEqual(['a'])
    const c = compareSuggestion(cur, { attributes: hostile }).find((x) => x.field === 'attributes')!
    expect(Object.keys(c.suggested as object)).toEqual(['a'])
  })
})

describe('decideRegeneration: all 64 combinations against an independent statement of the rules', () => {
  const latests = ['none', 'pending', 'failed', 'succeeded'] as const
  // The rules as a table of (condition -> result) in priority order, written separately from the implementation.
  const oracle = (i: RegenerationInput) => {
    const rules: [boolean, boolean, string][] = [
      [!i.aiEnabled, false, 'ai_disabled'],
      [i.latest === 'pending', false, 'generation_in_progress'],
      [i.requested, false, 'already_requested'],
      [i.latest === 'none', true, 'no_suggestion'],
      [i.latest === 'failed', true, 'previous_failed'],
      [i.inputsChanged, true, 'inputs_changed'],
      [i.dismissed, false, 'dismissed'],
      [true, false, 'unchanged_input'],
    ]
    const [, allowed, reason] = rules.find(([when]) => when)!
    return { allowed, reason }
  }
  for (const aiEnabled of [true, false]) for (const latest of latests) for (const dismissed of [true, false]) for (const inputsChanged of [true, false]) for (const requested of [true, false]) {
    const input = { aiEnabled, latest, dismissed, inputsChanged, requested }
    it(JSON.stringify(input), () => expect(decideRegeneration(input)).toEqual(oracle(input)))
  }
})
