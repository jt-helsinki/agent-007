// Test support shared by packages/domain and packages/db tests (`@marketplace/domain/testing`; not part of the package index).
// ONE seeded generator for property-style tests: mulberry32, which uses all 32 output bits (no low-bit patterns), deterministic, so a
// failure reproduces from the seed that tests print in their messages. Pure: no clock and no platform randomness.
export function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    seed,
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    /** A bigint of up to `digits` decimal digits, random sign. */
    big: (digits: number): bigint => {
      let s = ''
      const n = 1 + Math.floor(next() * digits)
      for (let i = 0; i < n; i++) s += Math.floor(next() * 10)
      return BigInt(s) * (next() < 0.5 ? -1n : 1n)
    },
  }
}
