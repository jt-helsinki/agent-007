// Task RPT02, web layer on real PostgreSQL: the report function returns the RPT01 result as exact, JSON-safe data (money strings, per-currency rows, statuses), refuses a bad
// scope with a code, never takes a workspace id, never reads another workspace, and logs an unexpected failure with its cause and no data. The metric SQL is proven in
// packages/db/test/reporting.test.ts.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { METRIC_IDS } from '@marketplace/domain'
import { getDb, schema } from '@marketplace/db'
import { REPORT_ERROR_STATUS, toClientError } from '../src/server/fn-errors'
import { REPORT_ERRORS } from '../src/lib/report-messages'
import { toPublicError } from '../src/server/public-errors'
import { getReportCore } from '../src/server/reports.core'
import type { ReportDto } from '../src/server/reports-dto'
import { reportInput } from '../src/server/reports-schemas'
import type { Ctx } from '../src/server/products.core'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const MAY = { from: '2026-05-01', to: '2026-05-31' }
const code = async (p: Promise<unknown>) => (await p.then(() => null, (e) => toClientError('t', e))) as (Error & { status?: number }) | null
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v))
const account = async (c: Ctx = ctx) => (await db.insert(schema.marketplaceAccounts).values({ workspaceId: c.workspace.id, providerKey: 'mock', displayName: 'Mock shop', externalAccountId: `ext-${randomUUID()}`, enabled: true }).returning())[0]!
async function sale(c: Ctx, accountId: string, over: { currency?: string; unit: bigint; qty?: number; cost?: bigint | null; at?: string }) {
  const currency = over.currency ?? 'EUR'
  const at = new Date(over.at ?? '2026-05-10T10:00:00Z')
  const [o] = await db.insert(schema.customerOrders).values({ workspaceId: c.workspace.id, accountId, externalOrderId: `ord-${randomUUID()}`, orderedAt: at, paidAt: at, paymentState: 'paid', currency }).returning()
  await db.insert(schema.orderLines).values({
    workspaceId: c.workspace.id, orderId: o!.id, productId: null, externalLineId: `l-${randomUUID()}`, quantity: over.qty ?? 1, unitPriceMinor: over.unit, currency,
    ...(over.cost != null ? { costSnapshotMinor: over.cost, costSnapshotCurrency: currency } : {}),
  })
  return o!
}

describe('input schema (untrusted input)', () => {
  const ok = (v: unknown) => reportInput.safeParse(v).success
  it('is strict, takes no workspace id and closes every list', () => {
    expect(ok(MAY)).toBe(true)
    expect(ok({ ...MAY, workspaceId: randomUUID() })).toBe(false)
    expect(ok({ from: MAY.from })).toBe(false)
    expect(ok({ ...MAY, from: '1 May' })).toBe(false)
    expect(ok({ ...MAY, dateBasis: 'delivered' })).toBe(false)
    expect(ok({ ...MAY, groupBy: 'product' })).toBe(false)
    expect(ok({ ...MAY, currency: 'eur' })).toBe(false)
    expect(ok({ ...MAY, accountIds: ['x'] })).toBe(false)
    expect(ok({ ...MAY, accountIds: Array.from({ length: 101 }, () => randomUUID()) })).toBe(false)
    expect(ok({ ...MAY, category: '' })).toBe(false)
    expect(ok({ ...MAY, category: 'x'.repeat(201) })).toBe(false)
    expect(ok({ ...MAY, metrics: [] })).toBe(false)
    expect(ok({ ...MAY, metrics: ['sales.nonsense'] })).toBe(false)
    expect(ok({ ...MAY, metrics: ['sales.revenue'], dateBasis: 'paid', groupBy: 'month', currency: 'EUR', accountIds: [randomUUID()], category: 'Homeware' })).toBe(true)
  })
})

describe('getReportCore', () => {
  it('returns every metric of the catalog in one snapshot, as plain JSON with exact money strings and the version and as-of on each', async () => {
    const a = await account()
    await sale(ctx, a.id, { unit: 10000n, qty: 2, cost: 4000n })
    const report = await getReportCore(db, ctx, MAY)
    const wire: ReportDto = json(report) // JSON.stringify would throw on a bigint
    expect(Object.keys(wire.metrics).sort()).toEqual([...METRIC_IDS].sort())
    const stamps = METRIC_IDS.map((id) => wire.metrics[id]!.stamp)
    expect(new Set(stamps.map((s) => s.asOf))).toEqual(new Set([wire.asOf]))
    expect(stamps.every((s) => typeof s.metricVersion === 'number' && s.metricVersion >= 1)).toBe(true)
    const revenue = wire.metrics['sales.revenue']!.rows[0]!
    expect(revenue.gross).toEqual({ minor: '20000', currency: 'EUR' })
    // No fee, shipping or refund is recorded for an imported order: unknown, never zero, and the contribution is incomplete rather than a clean number.
    const contribution = wire.metrics['sales.contribution']!.rows[0]!
    expect(contribution.components.fees.status).toBe('unknown')
    expect(contribution.components.fees.amountMinor).toBeNull()
    expect(contribution.contribution.status).toBe('incomplete')
    expect(wire.scope.timezone).toBe('Europe/Helsinki')
    expect(wire.interval.from).toBe('2026-04-30T21:00:00Z')
  })

  it('reports each currency on its own row and never adds them', async () => {
    const a = await account()
    await sale(ctx, a.id, { unit: 1000n })
    await sale(ctx, a.id, { unit: 2000n, currency: 'USD' })
    const wire = json(await getReportCore(db, ctx, { ...MAY, metrics: ['sales.revenue'] }))
    expect(wire.metrics['sales.revenue']!.rows.map((r) => [r.currency, r.gross.minor])).toEqual([['EUR', '1000'], ['USD', '2000']])
    const only = json(await getReportCore(db, ctx, { ...MAY, currency: 'USD', metrics: ['sales.revenue'] }))
    expect(only.metrics['sales.revenue']!.rows.map((r) => r.currency)).toEqual(['USD'])
  })

  it('runs only the metrics asked for', async () => {
    const wire = json(await getReportCore(db, ctx, { ...MAY, metrics: ['inventory.valuation'] }))
    expect(Object.keys(wire.metrics)).toEqual(['inventory.valuation'])
  })

  it('never reads another workspace', async () => {
    const other = await secondWorkspace()
    const otherCtx: Ctx = { userId: ctx.userId, workspace: other }
    const a = await account(otherCtx)
    await sale(otherCtx, a.id, { unit: 99900n })
    const wire = json(await getReportCore(db, ctx, { ...MAY, metrics: ['sales.revenue'] }))
    expect(wire.metrics['sales.revenue']!.rows).toEqual([])
    const theirs = json(await getReportCore(db, otherCtx, { ...MAY, metrics: ['sales.revenue'] }))
    expect(theirs.metrics['sales.revenue']!.rows[0]!.gross.minor).toBe('99900')
  })

  it('refuses a scope with a fixed code and status, before and after the database', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ from: '2026-02-30', to: '2026-03-01' }, 'invalid_date'],
      [{ from: '2026-06-01', to: '2026-05-01' }, 'range_reversed'],
      [{ from: '2000-01-01', to: '2026-05-01' }, 'range_too_long'],
      [{ ...MAY, currency: 'ZZZ' }, 'invalid_currency'],
    ]
    for (const [input, expected] of cases) {
      const e = await code(getReportCore(db, ctx, reportInput.parse(input)))
      expect(e?.message, expected).toBe(expected)
      expect(e?.status).toBe(422)
    }
  })

  it('maps a missing workspace to not_found', async () => {
    const gone: Ctx = { userId: ctx.userId, workspace: { ...ctx.workspace, id: randomUUID() } }
    const e = await code(getReportCore(db, gone, MAY))
    expect([e?.message, e?.status]).toEqual(['not_found', 404])
  })

  it('an unexpected failure becomes internal_error and is logged with its name, code and cause, never its message or data', async () => {
    const broken = { transaction: () => Promise.reject(Object.assign(new Error('select * from customer_orders where buyer = jane@example.test', { cause: Object.assign(new Error('secret row'), { name: 'DatabaseError', code: '57014' }) }), { name: 'DrizzleQueryError' })) }
    const lines: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line))
    try {
      const e = await code(getReportCore(broken as never, ctx, MAY))
      expect(e?.message).toBe('internal_error')
    } finally {
      spy.mockRestore()
    }
    expect(lines).toEqual(['[server] t failed: internal_error name=DrizzleQueryError code=unknown cause=DatabaseError/57014'])
    expect(lines.join()).not.toMatch(/jane|customer_orders|secret/)
  })
})

describe('report refusals', () => {
  it('every code the server can send has a sentence on screen', () => {
    for (const code of Object.keys(REPORT_ERROR_STATUS)) expect(REPORT_ERRORS[code === 'workspace_not_found' ? 'not_found' : code], code).toBeTruthy()
  })
})

describe('toPublicError cause', () => {
  it('adds the wrapped error name and code only when there is one, and never a message', () => {
    const lines: string[] = []
    toPublicError('x', Object.assign(new Error('boom', { cause: Object.assign(new Error('hidden detail'), { code: '40001' }) })), (l) => lines.push(l))
    expect(lines).toEqual(['[server] x failed: internal_error name=Error code=unknown cause=Error/40001'])
  })
})
