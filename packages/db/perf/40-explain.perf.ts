// EXPLAIN sweep (task H05): every read statement of the perf cases is planned (planning only) on the 10k/30k fixture, and a sequential scan over a table of
// 5,000 rows or more fails the test unless it is listed below WITH a reason. A new missing index (or an N+1 that scans per row) shows up here, not in production.
import { afterAll, describe, expect, inject, it } from 'vitest'
import { readCases } from './cases.ts'
import { badSeqScans, openAppDb } from './harness.ts'
import { perfSkipped } from './measure.ts'

const fixture = inject('fixture')
const { db, pool, captured, close } = openAppDb()
afterAll(() => close())

const MAX_STATEMENTS = 14

/** Known full scans: table -> why a scan is the right plan. Anything else is a defect. */
const ALLOWED: Record<string, string> = {
  products: 'search words are case-insensitive substring matches (ILIKE %x%) over sku, title, original title and keywords: no B-tree can serve them, and a scan of 10k narrow rows is ~25 ms. A trigram index is the next step beyond ~100k products (docs/performance.md).',
}

describe.skipIf(perfSkipped)('no unexplained full scan on the fixture', () => {
  it('plans every read of the perf cases', async () => {
    const offenders: string[] = []
    let explained = 0
    const statements: [string, number][] = []
    for (const c of readCases(fixture.workspaceId, fixture.accountIds, fixture.sampleLineId)) {
      captured.length = 0
      await c.run(db)
      statements.push([c.name, captured.length])
      const reads = new Map(captured.filter((q) => /^\s*(select|with)\b/i.test(q.text)).map((q) => [q.text, q]))
      for (const q of reads.values()) {
        explained++
        for (const scan of await badSeqScans(pool, q)) {
          if (!ALLOWED[scan.split(' ')[0]!]) offenders.push(`${c.name}: Seq Scan on ${scan}\n    ${q.text.slice(0, 200)}`)
        }
      }
    }
    // N+1 guard: a read path issues a fixed number of statements, never one per row of the page (the widest, the matrix, issues 12; a page has 25 to 100 rows).
    const chatty = statements.filter(([, n]) => n > MAX_STATEMENTS)
    expect(chatty, `statements per read above ${MAX_STATEMENTS} (an N+1?)`).toEqual([])
    expect(Math.max(...statements.map(([, n]) => n)), 'the guard measures something').toBeGreaterThan(3)
    expect(explained).toBeGreaterThan(40)
    expect(offenders, `unexplained sequential scans:\n${offenders.join('\n')}`).toEqual([])
  })
})
