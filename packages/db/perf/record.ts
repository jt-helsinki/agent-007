// Results of a perf run: one NDJSON line per measurement under <repo>/temp/perf/ (git-ignored), read back by docs/performance.md's table.
import { appendFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(import.meta.dirname, '../../../temp/perf')
export const resultsFile = (suite: string) => join(dir, `${suite}.ndjson`)

export function resetResults(suite: string): void {
  mkdirSync(dir, { recursive: true })
  rmSync(resultsFile(suite), { force: true })
}

export type Result = { name: string; unit: string; runs: number; min: number; p50: number; p95: number; max: number; budget: number | null; note?: string }

export function appendResult(suite: string, result: Result): void {
  mkdirSync(dir, { recursive: true })
  appendFileSync(resultsFile(suite), `${JSON.stringify(result)}\n`)
}
