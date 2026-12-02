import { describe, expect, it } from 'vitest'
import {
  RATE_LIMIT_DECAY_MS, RATE_LIMIT_MAX_DELAY_MS, isRateLimited, nextRateLimitState, parseRateLimitState, rateLimitDelayMs, rateLimitRemainingMs, retryDelayMs, type RateLimitState,
} from '../src/index.ts'

const low = () => 0
const high = () => 0.999999
const T0 = new Date('2026-03-01T10:00:00.000Z')

describe('rateLimitDelayMs', () => {
  it('honours the hint and never goes below it, whatever the jitter', () => {
    for (const hint of [1, 10, 45, 90, 600, 3600]) {
      for (const random of [low, () => 0.5, high]) {
        expect(rateLimitDelayMs({ hintSeconds: hint, consecutive: 1, random })).toBeGreaterThanOrEqual(retryDelayMs(hint))
      }
    }
  })
  it('adds at most 20 % jitter and uses the same floor and default as retryDelayMs (10 s, 60 s without a hint)', () => {
    expect(rateLimitDelayMs({ hintSeconds: 100, consecutive: 1, random: low })).toBe(100_000)
    expect(rateLimitDelayMs({ hintSeconds: 100, consecutive: 1, random: () => 0.5 })).toBe(110_000)
    expect(rateLimitDelayMs({ hintSeconds: 100, consecutive: 1, random: high })).toBeLessThanOrEqual(120_000)
    expect(rateLimitDelayMs({ hintSeconds: 100, consecutive: 1, random: high })).toBeGreaterThan(119_900)
    expect(rateLimitDelayMs({ hintSeconds: undefined, consecutive: 1, random: low })).toBe(60_000)
    expect(rateLimitDelayMs({ hintSeconds: 0, consecutive: 1, random: low })).toBe(10_000)
    expect(rateLimitDelayMs({ hintSeconds: Number.NaN, consecutive: 1, random: low })).toBe(60_000)
  })
  it('doubles for each limit in a row, up to 32 times the hint, and never beyond one hour', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8].map((consecutive) => rateLimitDelayMs({ hintSeconds: 20, consecutive, random: low }))
    expect(delays).toEqual([20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 640_000, 640_000])
    expect(rateLimitDelayMs({ hintSeconds: 600, consecutive: 6, random: high })).toBe(RATE_LIMIT_MAX_DELAY_MS)
    expect(rateLimitDelayMs({ hintSeconds: 86_400, consecutive: 1, random: high })).toBe(RATE_LIMIT_MAX_DELAY_MS)
  })
  it('treats a bad count or a random outside [0, 1) as the first limit without jitter excess', () => {
    expect(rateLimitDelayMs({ hintSeconds: 100, consecutive: 0, random: low })).toBe(100_000)
    expect(rateLimitDelayMs({ hintSeconds: 100, consecutive: -3, random: low })).toBe(100_000)
    expect(rateLimitDelayMs({ hintSeconds: 100, consecutive: 1, random: () => 7 })).toBe(120_000)
    expect(rateLimitDelayMs({ hintSeconds: 100, consecutive: 1, random: () => -7 })).toBe(100_000)
  })
})

describe('rate-limit state', () => {
  it('starts at 1, continues while the previous wait ended recently, and starts again after the decay window', () => {
    const first = nextRateLimitState(null, { now: T0, code: 'rate_limited', hintSeconds: 30, random: low })
    expect(first.state).toEqual({ until: '2026-03-01T10:00:30.000Z', consecutive: 1, code: 'rate_limited', at: T0.toISOString() })
    expect(first.delayMs).toBe(30_000)
    const later = new Date(T0.getTime() + 31_000)
    const second = nextRateLimitState(first.state, { now: later, code: 'unavailable', hintSeconds: 30, random: low })
    expect(second.state.consecutive).toBe(2)
    expect(second.state.code).toBe('unavailable')
    expect(second.delayMs).toBe(60_000)
    const muchLater = new Date(Date.parse(second.state.until) + RATE_LIMIT_DECAY_MS + 1)
    expect(nextRateLimitState(second.state, { now: muchLater, code: 'rate_limited', hintSeconds: 30, random: low }).state.consecutive).toBe(1)
    const justInside = new Date(Date.parse(second.state.until) + RATE_LIMIT_DECAY_MS - 1)
    expect(nextRateLimitState(second.state, { now: justInside, code: 'rate_limited', hintSeconds: 30, random: low }).state.consecutive).toBe(3)
  })
  it('isRateLimited and remaining follow the until instant', () => {
    const state: RateLimitState = { until: '2026-03-01T10:01:00.000Z', consecutive: 1, code: 'rate_limited', at: T0.toISOString() }
    expect(isRateLimited(state, T0)).toBe(true)
    expect(rateLimitRemainingMs(state, T0)).toBe(60_000)
    expect(isRateLimited(state, new Date(state.until))).toBe(false)
    expect(rateLimitRemainingMs(state, new Date('2026-03-01T11:00:00Z'))).toBe(0)
    expect(isRateLimited(null, T0)).toBe(false)
    expect(rateLimitRemainingMs(null, T0)).toBe(0)
  })
  it('parseRateLimitState accepts only a well formed record', () => {
    const good = { until: '2026-03-01T10:01:00.000Z', consecutive: 2, code: 'unavailable', at: '2026-03-01T10:00:00.000Z' }
    expect(parseRateLimitState(good)).toEqual(good)
    for (const bad of [null, 'x', [], {}, { ...good, until: 'nope' }, { ...good, at: 5 }, { ...good, consecutive: 0 }, { ...good, consecutive: 1.5 }, { ...good, consecutive: 1001 }, { ...good, code: 'auth_expired' }]) {
      expect(parseRateLimitState(bad)).toBeNull()
    }
  })
})
