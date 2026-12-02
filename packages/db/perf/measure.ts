// Measuring and budgets for the perf suites (task H05), shared by packages/db (vitest) and apps/worker (node:test): no test framework import.
//
// A budget is a generous multiple of the measured figure (docs/performance.md): it exists so a big regression (a lost index, an N+1) fails and a slow
// laptop does not. PERF_BUDGET_FACTOR (default 1) scales every budget for a slower machine. A budget miss THROWS: nothing here swallows an error.
import { appendResult, type Result } from './record.ts'

export const budgetFactor = (() => {
  const raw = process.env.PERF_BUDGET_FACTOR
  if (raw === undefined || raw === '') return 1
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0 || n > 100) throw new RangeError(`PERF_BUDGET_FACTOR must be a number above 0 and at most 100, got "${raw}"`)
  return n
})()

/** `pnpm perf` sets nothing; PERF_SKIP=1 turns the perf suites into no-ops (a machine that is busy or far slower than the budgets assume). */
export const perfSkipped = process.env.PERF_SKIP === '1'

export type Stats = { runs: number; min: number; p50: number; p95: number; max: number }

export function statsOf(samples: readonly number[]): Stats {
  if (samples.length === 0) throw new RangeError('no samples')
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!
  return { runs: sorted.length, min: sorted[0]!, p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1]! }
}

const round = (n: number) => Math.round(n * 100) / 100

/** Throws when the p95 of `stats` is above `budget` (already scaled). The message carries the measured figures. */
export function assertWithinBudget(name: string, stats: Stats, budget: number, unit = 'ms'): void {
  if (stats.p95 > budget) throw new Error(`perf budget exceeded: ${name}: p95 ${round(stats.p95)} ${unit} > budget ${round(budget)} ${unit} (p50 ${round(stats.p50)}, max ${round(stats.max)}, ${stats.runs} runs)`)
}

/** Records a measurement and enforces its budget. `budget` is the unscaled budget in `unit`; null records without enforcing (a figure for the document only). */
export function report(suite: string, name: string, samples: readonly number[], budget: number | null, options: { unit?: string; note?: string } = {}): Stats {
  const stats = statsOf(samples)
  const unit = options.unit ?? 'ms'
  const result: Result = { name, unit, runs: stats.runs, min: round(stats.min), p50: round(stats.p50), p95: round(stats.p95), max: round(stats.max), budget: budget === null ? null : round(budget * budgetFactor), ...(options.note ? { note: options.note } : {}) }
  appendResult(suite, result)
  console.log(`perf ${suite} ${name}: p50 ${result.p50} p95 ${result.p95} max ${result.max} ${unit} (${stats.runs} runs${result.budget === null ? '' : `, budget ${result.budget}`})`)
  if (budget !== null) assertWithinBudget(name, stats, budget * budgetFactor, unit)
  return stats
}

/** Times `fn` (`warmup` unrecorded runs, then `runs` recorded ones) in milliseconds, records and enforces the budget. */
export async function measure(suite: string, name: string, fn: () => Promise<unknown>, options: { budgetMs: number | null; runs?: number; warmup?: number; note?: string }): Promise<Stats> {
  const warmup = options.warmup ?? 2
  const runs = options.runs ?? 15
  for (let i = 0; i < warmup; i++) await fn()
  const samples: number[] = []
  for (let i = 0; i < runs; i++) {
    const started = performance.now()
    await fn()
    samples.push(performance.now() - started)
  }
  return report(suite, name, samples, options.budgetMs, options.note ? { note: options.note } : {})
}
