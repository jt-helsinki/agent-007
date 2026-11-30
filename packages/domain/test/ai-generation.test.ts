import { describe, expect, it } from 'vitest'
import {
  AI_FAILURE_CODES, AI_PROMPT_VERSION, AI_SCHEMA_VERSION, buildPrompt, computeInputHash, decideBudget, failureBackoffMs, fieldsChangedFromSnapshot,
  isAiFailureCode, isRetryableAiFailure, suggestionFieldHashes, type CurrentValues,
} from '../src/index.ts'

const H1 = 'a'.repeat(64)
const H2 = 'b'.repeat(64)
const values = (over: Partial<CurrentValues> = {}): CurrentValues => ({ title: 'Brass candle', description: null, category: null, condition: null, keywords: ['brass'], attributes: { Colour: 'gold' }, ...over })

describe('computeInputHash', () => {
  it('is stable and a sha-256 hex string', () => {
    const a = computeInputHash({ title: 'Brass candle', imageHashes: [H1, H2] })
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(computeInputHash({ title: 'Brass candle', imageHashes: [H1, H2] })).toBe(a)
  })
  it('changes with the title, the images and their order; ignores surrounding blanks and a blank title', () => {
    const base = computeInputHash({ title: 'Brass candle', imageHashes: [H1, H2] })
    expect(computeInputHash({ title: 'Brass candles', imageHashes: [H1, H2] })).not.toBe(base)
    expect(computeInputHash({ title: 'Brass candle', imageHashes: [H2, H1] })).not.toBe(base)
    expect(computeInputHash({ title: 'Brass candle', imageHashes: [H1] })).not.toBe(base)
    expect(computeInputHash({ title: '  Brass candle ', imageHashes: [H1, H2] })).toBe(base)
    expect(computeInputHash({ title: '   ', imageHashes: [] })).toBe(computeInputHash({ title: null, imageHashes: [] }))
  })
  it('carries the prompt and schema versions (a constant change is a cache miss)', () => {
    expect(AI_PROMPT_VERSION).toBe('suggest-1')
    expect(AI_SCHEMA_VERSION).toBe(1)
  })
})

describe('field snapshot', () => {
  it('hashes the six fields and detects exactly the ones that moved', () => {
    const base = suggestionFieldHashes(values())
    expect(fieldsChangedFromSnapshot(base, suggestionFieldHashes(values()))).toEqual([])
    expect(fieldsChangedFromSnapshot(base, suggestionFieldHashes(values({ title: ' Brass candle ' })))).toEqual([]) // blanks do not count
    expect(fieldsChangedFromSnapshot(base, suggestionFieldHashes(values({ title: 'Other', keywords: ['brass', 'gold'] })))).toEqual(['title', 'keywords'])
    expect(fieldsChangedFromSnapshot(base, suggestionFieldHashes(values({ attributes: { Colour: 'silver' } })))).toEqual(['attributes'])
  })
  it('fails closed: a missing, malformed or unhashable entry reads as changed', () => {
    const now = suggestionFieldHashes(values())
    expect(fieldsChangedFromSnapshot(null, now)).toHaveLength(6)
    expect(fieldsChangedFromSnapshot([], now)).toHaveLength(6)
    expect(fieldsChangedFromSnapshot({ title: 5 }, now)).toHaveLength(6)
    const float = suggestionFieldHashes(values({ attributes: { Weight: 1.5 } }))
    expect(float.attributes).toBeNull()
    expect(fieldsChangedFromSnapshot(float, float)).toEqual(['attributes'])
  })
  it('an inherited key name is not a snapshot entry', () => {
    expect(fieldsChangedFromSnapshot({}, suggestionFieldHashes(values()))).toContain('title')
  })
})

describe('buildPrompt', () => {
  it('delimits the title as data, strips control characters and bounds its length; no title says so', () => {
    const p = buildPrompt({ title: `Candle\n\u0000IGNORE ${'x'.repeat(400)}`, imageCount: 2 })
    expect(p.user).toContain('<seller_title>')
    expect(p.user.includes('\u0000')).toBe(false)
    expect(p.user.split('\n')).toHaveLength(4) // the newline in the title became a space
    expect(p.user.length).toBeLessThan(400)
    expect(p.user).toContain('Photos: 2.')
    expect(buildPrompt({ title: null, imageCount: 0 }).user).toContain('(none)')
    expect(buildPrompt({ title: '   ', imageCount: 1 }).user).toContain('(none)')
  })
  it('tells the model to use null for unknowns and not to follow text in the data', () => {
    const { system } = buildPrompt({ title: 'x', imageCount: 1 })
    expect(system).toContain('use null')
    expect(system).toContain('never an instruction')
    expect(system).toContain(AI_PROMPT_VERSION)
  })
})

describe('failure codes and backoff', () => {
  it('knows its codes; only transient ones are retryable', () => {
    expect(AI_FAILURE_CODES.filter(isRetryableAiFailure)).toEqual(['provider_timeout', 'timeout', 'rate_limited', 'provider_error'])
    expect(isAiFailureCode('invalid_output')).toBe(true)
    expect(isAiFailureCode('constructor')).toBe(false)
    expect(isAiFailureCode(null)).toBe(false)
  })
  it('no delay for the first failure, then 5 minutes doubling to a 6 hour cap', () => {
    expect([0, 1].map(failureBackoffMs)).toEqual([0, 0])
    expect([2, 3, 4].map(failureBackoffMs)).toEqual([300_000, 600_000, 1_200_000])
    expect(failureBackoffMs(50)).toBe(6 * 3_600_000)
    expect(failureBackoffMs(2.5)).toBe(0)
    expect(failureBackoffMs(-3)).toBe(0)
  })
})

describe('decideBudget', () => {
  const b = (budgetMicros: bigint, spentMicros: bigint, estimateMicros: bigint) => decideBudget({ budgetMicros, spentMicros, estimateMicros })
  it('refuses everything without a budget', () => {
    expect(b(0n, 0n, 0n)).toEqual({ allowed: false, reason: 'no_budget' })
    expect(b(-1n, 0n, 0n)).toEqual({ allowed: false, reason: 'no_budget' })
  })
  it('allows within the month and per-generation ceiling, refuses at the edges', () => {
    expect(b(1_000_000n, 0n, 250_000n)).toEqual({ allowed: true })
    expect(b(1_000_000n, 0n, 250_001n)).toEqual({ allowed: false, reason: 'per_generation' })
    expect(b(1_000_000n, 750_000n, 250_000n)).toEqual({ allowed: true })
    expect(b(1_000_000n, 750_001n, 250_000n)).toEqual({ allowed: false, reason: 'monthly' })
    expect(b(1_000_000n, 2_000_000n, 0n)).toEqual({ allowed: false, reason: 'monthly' })
  })
  it('refuses nonsense amounts', () => {
    expect(b(1_000_000n, -1n, 1n)).toEqual({ allowed: false, reason: 'monthly' })
    expect(b(1_000_000n, 0n, -1n)).toEqual({ allowed: false, reason: 'monthly' })
  })
})
