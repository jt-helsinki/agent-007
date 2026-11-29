import { describe, expect, it } from 'vitest'
import { costSentence, defaultSelection, describeChange, failureText, formatCostMicros, isSelectable, REGENERATION_TEXT, selectedStale } from '../../src/lib/suggestions'
import { describeAudit } from '../../src/lib/audit'
import { readyPanel, suggestionField } from './fixtures'

const fields = readyPanel().suggestion!.fields

describe('selection', () => {
  it('only additive fields are ticked by default; replace, stale, same and unknown are not', () => {
    expect(defaultSelection(fields)).toEqual(['title', 'keywords', 'attributes'])
  })
  it('selectable means there is something to apply', () => {
    expect(fields.filter(isSelectable).map((f) => f.field)).toEqual(['title', 'description', 'category', 'keywords', 'attributes'])
  })
  it('lists the selected stale fields (these need agreement)', () => {
    expect(selectedStale(fields, ['title', 'description'])).toEqual(['description'])
    expect(selectedStale(fields, ['title'])).toEqual([])
  })
})

describe('describeChange', () => {
  it('text fields say from and to; empty is stated, never blank', () => {
    expect(describeChange(fields[0]!)).toBe('Empty to Brass candle holder, two arm')
    expect(describeChange(fields[2]!)).toBe('Homeware to Candle holders')
  })
  it('keywords and attributes say what is added or changed and that the rest stays', () => {
    expect(describeChange(fields[4]!)).toBe('Adds candle, holder. Existing keywords stay.')
    expect(describeChange(fields[5]!)).toBe('Adds Material: Brass. Other attributes stay.')
    const changed = suggestionField('attributes', { status: 'replaces', current: { Colour: 'Silver' }, after: { Colour: 'Gold', Material: 'Brass' }, added: ['Material'], changed: ['Colour'] })
    expect(describeChange(changed)).toBe('Adds Material: Brass; changes Colour from Silver to Gold. Other attributes stay.')
  })
})

describe('cost and wording', () => {
  it('formats millionths exactly, with at least two decimals', () => {
    expect(formatCostMicros('12300', 'EUR', 'en')).toBe('€0.0123')
    expect(formatCostMicros('1000000', 'EUR', 'en')).toBe('€1.00')
    expect(formatCostMicros('5', 'USD', 'en')).toBe('$0.000005')
    expect(formatCostMicros('123456789012', 'EUR', 'en')).toBe('€123,456.789012')
    expect(formatCostMicros('x', 'EUR', 'en')).toBe('—')
  })
  it('cost sentence only when a request is allowed; without a past cost it says it is not known', () => {
    expect(costSentence({ allowed: false, reason: 'unchanged_input', lastCost: null })).toBe('')
    expect(costSentence({ allowed: true, reason: 'no_suggestion', lastCost: null })).toContain('not known in advance')
    expect(costSentence({ allowed: true, reason: 'inputs_changed', lastCost: { micros: '12300', currency: 'EUR' } })).toContain('about')
  })
  it('every regeneration reason has a sentence', () => {
    for (const r of ['no_suggestion', 'previous_failed', 'inputs_changed', 'dismissed', 'ai_disabled', 'generation_in_progress', 'already_requested', 'unchanged_input'] as const) expect(REGENERATION_TEXT[r].length).toBeGreaterThan(10)
  })
  it('failure text maps known codes, and anything else is generic', () => {
    expect(failureText('provider_timeout', 'failed')).toContain('in time')
    expect(failureText('whatever_code', 'failed')).toBe('The request failed.')
    expect(failureText('provider_timeout ', 'failed')).toBe('The request failed.')
    expect(failureText(null, 'unreadable')).toContain('could not be read')
  })
})

describe('history wording for AI events', () => {
  const entry = (action: string, change: object) => ({ id: 'x', occurredAt: '2026-11-29T10:00:00.000Z', actor: { type: 'user', userId: 'u', name: null }, action, change: change as never, correlationId: null })
  it('labels the update and the apply events', () => {
    expect(describeAudit(entry('product.update', { source: 'ai', fields: { title: { from: null, to: 'X' } }, versionFrom: 1, versionTo: 2 })).title).toBe('Details edited from an AI suggestion')
    const apply = describeAudit(entry('product.ai.apply', { fields: ['title', 'keywords'], provider: 'p', model: 'm', replacedStale: ['title'] }))
    expect(apply.title).toBe('AI suggestion applied')
    expect(apply.details.map((d) => d.text)).toEqual(['Title, Keywords', 'Title'])
    expect(describeAudit(entry('product.ai.dismiss', {})).title).toBe('AI suggestion dismissed')
    expect(describeAudit(entry('product.ai.regenerate_requested', {})).title).toBe('New AI suggestion requested')
  })
})
