// Mutation-testing additions (task C10): the wording and selection helpers of the AI suggestion panel (pure, no database).
import { describe, expect, it } from 'vitest'
import {
  agreementLabel, AI_OFF_TEXT, attributeLines, costSentence, defaultSelection, describeChange, failureText, fieldLabel, formatCostMicros, formatList, isSelectable, keywordList,
  RECORDED_TEXT, REGENERATION_TEXT, selectedStale, STATUS_LABEL, STATUS_TEXT,
} from '../src/lib/suggestions'

const f = (over: Record<string, unknown>) => ({ field: 'title', status: 'adds', current: null, after: null, added: [], changed: [], ...over }) as never

describe('selection', () => {
  it('only fields with something to apply are selectable', () => {
    for (const status of ['adds', 'replaces', 'stale']) expect(isSelectable({ status } as never)).toBe(true)
    for (const status of ['same', 'unavailable']) expect(isSelectable({ status } as never)).toBe(false)
  })
  it('ticks only the additive fields, in the domain order', () => {
    const fields = [f({ field: 'category', status: 'adds' }), f({ field: 'title', status: 'replaces' }), f({ field: 'keywords', status: 'adds' }), f({ field: 'description', status: 'stale' })]
    expect(defaultSelection(fields)).toEqual(['keywords', 'category'].sort((a, b) => defaultSelection(fields).indexOf(a as never) - defaultSelection(fields).indexOf(b as never)))
    expect(defaultSelection(fields).sort()).toEqual(['category', 'keywords'])
    expect(defaultSelection([])).toEqual([])
  })
  it('lists the ticked fields the owner edited since', () => {
    const fields = [f({ field: 'title', status: 'stale' }), f({ field: 'category', status: 'stale' }), f({ field: 'keywords', status: 'adds' })]
    expect(selectedStale(fields, ['title', 'keywords'] as never)).toEqual(['title'])
    expect(selectedStale(fields, [])).toEqual([])
  })
  it('has a label and a sentence for every status', () => {
    expect(STATUS_LABEL).toEqual({ adds: 'New', replaces: 'Replaces', stale: 'You edited', same: 'Matches', unavailable: 'Unknown' })
    expect(Object.keys(STATUS_TEXT).sort()).toEqual(['adds', 'replaces', 'same', 'stale', 'unavailable'])
    expect(STATUS_TEXT.replaces).toBe('Replaces the current value')
    expect(STATUS_TEXT.same).toBe('Already matches the product')
    expect(fieldLabel('title' as never)).toBeTruthy()
  })
})

describe('describing a change', () => {
  it('keywords', () => {
    expect(describeChange(f({ field: 'keywords', added: ['a', 'b'] }))).toBe('Adds a, b. Existing keywords stay.')
    expect(describeChange(f({ field: 'keywords', added: [] }))).toBe('No change.')
  })
  it('attributes', () => {
    expect(describeChange(f({ field: 'attributes', current: { size: 'S', color: 'red' }, after: { size: 'M', color: 'red', brand: 'X' }, added: ['brand'], changed: ['size'] })))
      .toBe('Adds brand: X; changes size from S to M. Other attributes stay.')
    expect(describeChange(f({ field: 'attributes', current: {}, after: { n: 3 }, added: ['n'], changed: [] }))).toBe('Adds n: 3. Other attributes stay.')
    expect(describeChange(f({ field: 'attributes', current: null, after: null, added: [], changed: [] }))).toBe('No change.')
    expect(describeChange(f({ field: 'attributes', current: [1], after: [2], added: ['x'], changed: [] }))).toBe('Adds x: Unknown. Other attributes stay.')
    expect(describeChange(f({ field: 'attributes', current: { a: null }, after: { a: 'b' }, added: [], changed: ['a'] }))).toBe('Changes a from Unknown to b. Other attributes stay.')
  })
  it('text fields', () => {
    expect(describeChange(f({ current: 'Old', after: 'New' }))).toBe('Old to New')
    expect(describeChange(f({ current: '   ', after: 'New' }))).toBe('Empty to New')
    expect(describeChange(f({ current: null, after: 'New' }))).toBe('Empty to New')
    expect(describeChange(f({ current: 5, after: null }))).toBe('Empty to Unknown')
    expect(describeChange(f({ current: 'Old', after: { a: 1 } }))).toBe('Old to {"a":1}')
    expect(describeChange(f({ current: 'Old', after: undefined }))).toBe('Old to Unknown')
  })
  it('attribute and keyword lists drop what is not usable', () => {
    expect(attributeLines({ a: 'x', b: null, c: 2 })).toEqual([{ key: 'a', value: 'x' }, { key: 'b', value: 'Unknown' }, { key: 'c', value: '2' }])
    expect(attributeLines(['x'])).toEqual([])
    expect(attributeLines(null)).toEqual([])
    expect(attributeLines('s')).toEqual([])
    expect(keywordList(['a', 1, 'b', null] as never)).toEqual(['a', 'b'])
    expect(keywordList({ a: 1 })).toEqual([])
  })
})

describe('sentences', () => {
  it('has one sentence per regeneration reason', () => {
    expect(Object.keys(REGENERATION_TEXT).sort()).toEqual(['ai_disabled', 'already_requested', 'dismissed', 'generation_in_progress', 'inputs_changed', 'no_suggestion', 'previous_failed', 'unchanged_input'])
    expect(REGENERATION_TEXT.no_suggestion).toMatch(/^No suggestion has been made yet/)
    expect(REGENERATION_TEXT.unchanged_input).toMatch(/^Not needed/)
    expect(RECORDED_TEXT).toBe('Recorded. Nothing will run until AI generation is switched on.')
    expect(AI_OFF_TEXT).toEqual({ disabled: 'AI suggestions are turned off for this workspace.', not_configured: 'AI suggestions are not set up yet.' })
  })
  it('joins lists in the viewer language and falls back when the locale is invalid', () => {
    expect(formatList(['a', 'b', 'c'], 'en')).toBe('a, b, and c')
    expect(formatList(['a', 'b'], 'en')).toBe('a and b')
    expect(formatList(['a'], 'en')).toBe('a')
    expect(formatList(['a', 'b', 'c'], 'not a locale!!')).toBe('a, b, c')
  })
  it('agreement labels differ for additive and replaceable fields', () => {
    expect(agreementLabel('keywords' as never)).toBe(`Apply anyway: I edited ${fieldLabel('keywords' as never).toLowerCase()} after this suggestion was made`)
    expect(agreementLabel('attributes' as never)).toMatch(/^Apply anyway: I edited /)
    expect(agreementLabel('title' as never)).toBe(`Replace my edit of ${fieldLabel('title' as never).toLowerCase()}`)
  })
  it('failure wording is fixed per code', () => {
    expect(failureText(null, 'unreadable')).toBe('The saved suggestion could not be read, so none of it is used.')
    expect(failureText('rate_limited', 'unreadable')).toBe('The saved suggestion could not be read, so none of it is used.')
    const table: Record<string, string> = {
      provider_timeout: 'The AI provider did not answer in time.', timeout: 'The AI provider did not answer in time.', rate_limited: 'The AI provider asked us to slow down.',
      provider_error: 'The AI provider reported an error.', invalid_output: 'The AI provider returned a result that did not pass validation.',
      budget_exceeded: 'The AI budget limit was reached.', images_unavailable: 'The photos could not be read for the request.',
    }
    for (const [code, text] of Object.entries(table)) expect(failureText(code, 'failed'), code).toBe(text)
    for (const code of [null, '', 'nope', 'toString']) expect(failureText(code, 'failed')).toBe('The request failed.')
  })
})

describe('cost', () => {
  it('formats micros exactly', () => {
    expect(formatCostMicros('12300', 'EUR', 'en')).toBe('€0.0123')
    expect(formatCostMicros('0', 'EUR', 'en')).toBe('€0.00')
    expect(formatCostMicros('1000000', 'USD', 'en')).toBe('$1.00')
    expect(formatCostMicros('1500000', 'USD', 'en')).toBe('$1.50')
    expect(formatCostMicros('123456789', 'USD', 'en')).toBe('$123.456789')
    expect(formatCostMicros('1', 'USD', 'en')).toBe('$0.000001')
    expect(formatCostMicros('12', 'USD', 'en')).toBe('$0.000012')
    expect(formatCostMicros('1.5', 'USD', 'en')).toBe('—')
    expect(formatCostMicros('', 'USD', 'en')).toBe('—')
    expect(formatCostMicros('-1', 'USD', 'en')).toBe('—')
    expect(formatCostMicros('1'.repeat(20), 'USD', 'en')).not.toBe('—')
    expect(formatCostMicros('1'.repeat(21), 'USD', 'en')).toBe('—')
    expect(formatCostMicros('1500000', 'x', 'en')).toBe('1.50 x')
  })
  it('says nothing when a request is not allowed, and what is known otherwise', () => {
    expect(costSentence({ allowed: false } as never, 'en')).toBe('')
    expect(costSentence({ allowed: true, lastCost: null } as never, 'en')).toBe('The cost is not known in advance. It is recorded after the run.')
    expect(costSentence({ allowed: true, lastCost: { micros: '12300', currency: 'EUR' } } as never, 'en'))
      .toBe('The last run cost about €0.0123. The cost of a new run is recorded after it finishes.')
  })
})
