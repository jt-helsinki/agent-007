// Deterministic time and ids for the mock provider (task M02). No timers, no `Date.now()`, no `Math.random()`: tests advance the
// clock by hand and the id generator is a seeded, counter-based sequence, so two runs of the same script produce the same output.

/** What the mock needs from time. A real clock is `{ now: () => new Date() }`. */
export type Clock = { readonly now: () => Date }

/** A clock that only moves when the test says so. */
export type ManualClock = Clock & {
  advance(milliseconds: number): void
  set(at: Date): void
  /** Back to the start instant. */
  reset(): void
}

export const DEFAULT_START = '2026-01-15T10:00:00.000Z'

export function createManualClock(start: Date | string = DEFAULT_START): ManualClock {
  const first = new Date(start).getTime()
  if (!Number.isFinite(first)) throw new TypeError('the clock start is not a valid date')
  let current = first
  return {
    now: () => new Date(current),
    advance(milliseconds) {
      if (!Number.isFinite(milliseconds) || milliseconds < 0) throw new RangeError('a clock only moves forward')
      current += milliseconds
    },
    set(at) {
      const t = at.getTime()
      if (!Number.isFinite(t)) throw new TypeError('not a valid date')
      current = t
    },
    reset() {
      current = first
    },
  }
}

export type IdGenerator = {
  /** The next id for a kind, for example `next('L')` gives `L-1k3f9a`. Printable ASCII, no spaces, unique per generator. */
  next(prefix: string): string
  /** Restarts the sequence (same seed, so the same ids again). */
  reset(): void
}

const hashSeed = (seed: number | string): number => {
  let h = 2166136261
  for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  return h >>> 0
}

/** mulberry32 PRNG: tiny, deterministic. */
function sequence(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function createSeededIds(seed: number | string = 1): IdGenerator {
  const base = hashSeed(seed)
  let random = sequence(base)
  let counter = 0
  return {
    next(prefix) {
      if (!/^[A-Za-z][A-Za-z0-9]{0,15}$/.test(prefix)) throw new TypeError('an id prefix is 1 to 16 letters and digits')
      counter += 1
      return `${prefix}-${counter.toString(36)}${Math.floor(random() * 36 ** 4).toString(36).padStart(4, '0')}`
    },
    reset() {
      random = sequence(base)
      counter = 0
    },
  }
}
