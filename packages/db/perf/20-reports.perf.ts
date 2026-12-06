// The report engine over the fixture (task H05): `runReport` for the whole catalogue and per metric, over a month and over the twelve months of orders
// (15,000 orders, 18,750 lines, 40,000 finance entries, 10,000 products, 30,000 listings). One report is ONE read-only snapshot transaction.
import { afterAll, describe, expect, inject, it } from 'vitest'
import { METRIC_CATALOG } from '@marketplace/domain'
import { runReport } from '../src/index.ts'
import { FIXTURE_ORDER_RANGE } from '../test-support/perf-fixture.ts'
import { openAppDb } from './harness.ts'
import { measure, perfSkipped } from './measure.ts'

const fixture = inject('fixture')
const { db, close } = openAppDb()
const ws = fixture.workspaceId
afterAll(() => close())

// A report is not a paginated page (N11 does not apply). A whole report is ~140 ms, one metric ~80 ms at most; the budgets sit well below what the PostgreSQL JIT
// compiler added before the fix (~520 ms per sales metric), so losing `set local jit = off` in runReport fails here.
const REPORT_MS = 1000
const METRIC_MS = 400
const YEAR = { ...FIXTURE_ORDER_RANGE }
const MONTH = { from: '2026-03-01', to: '2026-03-31' }

describe.skipIf(perfSkipped)('runReport over the fixture', () => {
  it('whole catalogue, twelve months', async () => {
    const run = await runReport(db, ws, YEAR)
    expect(Object.keys(run.metrics).sort()).toEqual(METRIC_CATALOG.map((m) => m.id).sort())
    const revenue = run.metrics['sales.revenue']!.rows
    expect(revenue.length).toBeGreaterThan(0)
    await measure('db', 'report: whole catalogue, 12 months', () => runReport(db, ws, YEAR), { budgetMs: REPORT_MS, runs: 8 })
  })
  it('whole catalogue, one month', async () => {
    await measure('db', 'report: whole catalogue, 1 month', () => runReport(db, ws, MONTH), { budgetMs: REPORT_MS, runs: 8 })
  })
  it('one account, grouped by month', async () => {
    const scope = { ...YEAR, accountIds: [fixture.accountIds[0]!], groupBy: 'month' }
    await runReport(db, ws, scope)
    await measure('db', 'report: one account grouped by month', () => runReport(db, ws, scope), { budgetMs: REPORT_MS, runs: 8 })
  })
  for (const metric of METRIC_CATALOG) {
    it(`metric ${metric.id}, twelve months`, async () => {
      const run = await runReport(db, ws, YEAR, [metric.id])
      expect(run.metrics[metric.id]).toBeDefined()
      await measure('db', `report metric: ${metric.id}`, () => runReport(db, ws, YEAR, [metric.id]), { budgetMs: METRIC_MS, runs: 8 })
    })
  }
})
