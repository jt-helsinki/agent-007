// Memory budget of the derivation (task C03 fix pass, M1). The worker container has 768m. A child process derives the WORST CASE
// the pixel caps admit (16 MP progressive JPEG, interlaced PNG, lossless WebP: `maxPixelsHeavy`; baseline JPEG up to 24 MP) through
// the real thread deriver and reports its peak RSS; the budget leaves room for Graphile, pg and the download buffer. Measured on macOS
// arm64 only (maxRSS units and allocator differ on Linux: re-measure in the container, H01).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'media-memory-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const BUDGET_MIB = 640 // 768m minus about 128 MiB for the rest of the worker (measured idle process about 100 MiB, one 25 MiB download buffer)

function peak(kind: string, w: number, h: number, ext: string): number {
  const file = join(dir, `${kind}-${w}x${h}.${ext}`)
  const gen = spawnSync(process.execPath, [join(import.meta.dirname, '../test-support/rss-gen.ts'), kind, String(w), String(h), file], { encoding: 'utf8', timeout: 120_000 })
  assert.equal(gen.status, 0, gen.stderr)
  assert.ok(statSync(file).size <= 25 * 1024 * 1024, 'the sample is a legal upload (25 MiB at most)')
  const run = spawnSync(process.execPath, [join(import.meta.dirname, '../test-support/rss-derive.ts'), file], { encoding: 'utf8', timeout: 120_000 })
  assert.equal(run.status, 0, run.stderr)
  const out = JSON.parse(run.stdout.trim().split('\n').pop()!) as { variants: number; peakMiB: number }
  assert.equal(out.variants, 2)
  console.log(`# peak RSS ${kind} ${w}x${h}: ${out.peakMiB} MiB`)
  return out.peakMiB
}

describe('derivation memory inside the 768m worker budget', { timeout: 300_000 }, () => {
  test('the capped worst cases (16 MP progressive JPEG, interlaced PNG, lossless WebP; 4000x4000) derive within budget', () => {
    for (const [kind, ext] of [['jpeg-prog', 'jpg'], ['png-interlaced', 'png'], ['webp-lossless', 'webp']] as const) {
      const mib = peak(kind, 4000, 4000, ext)
      assert.ok(mib < BUDGET_MIB, `${kind} 16 MP peaked at ${mib} MiB, budget ${BUDGET_MIB}`)
    }
  })
  test('a 24 MP baseline JPEG (the largest light-format input) derives within budget; a wide 8000x2000 lossless WebP (16 MP, at the cap) does too', () => {
    assert.ok(peak('jpeg-base', 6000, 4000, 'jpg') < BUDGET_MIB)
    assert.ok(peak('webp-lossless', 8000, 2000, 'webp') < BUDGET_MIB)
  })
})
