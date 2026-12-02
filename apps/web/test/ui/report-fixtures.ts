// Fictional fixtures and a fake server layer for the Reports UI tests (never imported by production code).
import { vi } from 'vitest'
import { metricDefinition, type MetricId } from '@marketplace/domain'
import type { ReportAccountChoice, ReportsApi } from '../../src/lib/reports-api'
import type { ReportDto } from '../../src/server/reports-dto'
import type { ReportInput } from '../../src/server/reports-schemas'

export const rid = { acc: (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}` }
export const AS_OF = '2026-12-01T10:15:30.000Z'
export const harbour: ReportAccountChoice = { id: rid.acc(1), label: 'Harbour Market', providerKey: 'alpha' }
export const craft: ReportAccountChoice = { id: rid.acc(2), label: 'Craft Corner', providerKey: 'beta' }
export const accountChoices = (): ReportAccountChoice[] => [harbour, craft, { id: rid.acc(9), label: 'Manual sales', providerKey: 'manual' }]

type Counts = { known: number; estimated: number; incomplete: number; unknown: number }
const c = (over: Partial<Counts> = {}): Counts => ({ known: 0, estimated: 0, incomplete: 0, unknown: 0, ...over })
export const figure = (status: string, minor: string | null, currency: string, counts: Partial<Counts> = {}) => ({ status, amountMinor: minor, currency, counts: c(counts) })
const eur = (minor: string) => ({ minor, currency: 'EUR' })
const usd = (minor: string) => ({ minor, currency: 'USD' })

const scope = (over: Record<string, unknown> = {}) => ({ timezone: 'Europe/Helsinki', from: '2026-11-01', to: '2026-11-30', dateBasis: 'ordered', currency: null, accountIds: null, category: null, groupBy: 'none', ...over })
const interval = { from: '2026-10-31T22:00:00Z', to: '2026-11-30T22:00:00Z' }
const stamp = (id: MetricId, sc = scope()) => ({ metricId: id, metricVersion: metricDefinition(id).version, asOf: AS_OF, scope: sc as never, interval: metricDefinition(id).time === 'interval' ? interval : null })

/** EUR: fully recorded refunds, fees unknown (so contribution is incomplete); USD: refunds unknown (so net is unknown). Two currencies, never added. */
export function salesMetrics(group: 'none' | 'account' | 'month' = 'none', undated = 0): ReportDto['metrics'] {
  const sc = scope({ groupBy: group })
  const buckets = group === 'account' ? [rid.acc(1), rid.acc(2)] : group === 'month' ? ['2026-11', '2026-12'] : ['']
  const rev = (bucket: string, i: number, currency: 'EUR' | 'USD') => {
    const money = currency === 'EUR' ? eur : usd
    const gross = currency === 'EUR' ? 20000 + i * 1000 : 12000
    return {
      currency, bucket, orders: 3 + i, lines: 4 + i, units: 5 + i, gross: money(String(gross)),
      refunds: currency === 'EUR' ? figure('known', '-500', 'EUR', { known: 3 + i }) : figure('unknown', null, 'USD', { unknown: 2 }),
      netItem: currency === 'EUR' ? figure('known', String(gross - 500), 'EUR', { known: 3 + i }) : figure('unknown', null, 'USD', { unknown: 2 }),
    }
  }
  const rows = (['EUR', 'USD'] as const).flatMap((cur) => buckets.map((b, i) => rev(b, i, cur)))
  const contribution = rows.map((r) => ({
    currency: r.currency, bucket: r.bucket, orders: r.orders, units: r.units, gross: r.gross,
    components: {
      refunds: r.refunds,
      shipping: { ...figure('unknown', null, r.currency, { unknown: r.orders }), collected: { minor: '0', currency: r.currency }, expense: { minor: '0', currency: r.currency } },
      fees: figure('unknown', null, r.currency, { unknown: r.orders }),
      adjustments: figure('known', '0', r.currency, { known: r.orders }),
      costOfGoodsSold: r.currency === 'EUR' ? figure('incomplete', '4000', 'EUR', { known: 2, unknown: 2 }) : figure('unknown', null, 'USD', { unknown: 2 }),
    },
    contribution: { amount: { minor: r.currency === 'EUR' ? '15500' : '12000', currency: r.currency }, status: 'incomplete' },
  }))
  const fees = rows.map((r) => ({
    currency: r.currency, bucket: r.bucket, orders: r.orders, gross: r.gross, fees: figure('unknown', null, r.currency, { unknown: r.orders }), refunds: r.refunds, refundedOrders: 1,
    feeRate: null, refundRate: r.currency === 'EUR' ? '0.0250' : null,
  }))
  return {
    'sales.revenue': { stamp: stamp('sales.revenue', sc), rows, excluded: { undatedOrders: undated } },
    'sales.contribution': { stamp: stamp('sales.contribution', sc), rows: contribution },
    'finance.fees_refunds': { stamp: stamp('finance.fees_refunds', sc), rows: fees },
  } as never
}

export function inventoryMetrics(): ReportDto['metrics'] {
  const bucket = (label: string, units: number, unknownUnits = 0) => ({ bucket: label, products: units, units, value: units === 0 ? figure('known', '0', 'EUR') : unknownUnits > 0 ? figure('incomplete', String(units * 1000), 'EUR', { known: 1, unknown: 1 }) : figure('known', String(units * 1000), 'EUR', { known: units }), unknownCost: { products: unknownUnits, units: unknownUnits } })
  return {
    'inventory.valuation': { stamp: stamp('inventory.valuation'), rows: [{ currency: 'EUR', products: 6, units: 9, reservedUnits: 1, value: figure('incomplete', '7000', 'EUR', { known: 5, unknown: 1 }), unknownCost: { products: 1, units: 2 } }] },
    'inventory.age': { stamp: stamp('inventory.age'), rows: [{ currency: 'EUR', buckets: [bucket('0-30', 4), bucket('31-90', 3, 1), bucket('91-180', 2), bucket('181-365', 0), bucket('366+', 0)] }] },
    'inventory.sell_through': { stamp: stamp('inventory.sell_through'), rows: [{ openingUnits: 20, additions: 4, unitsSold: 6, reversals: 1, netUnitsSold: 5, writtenOff: 1, denominator: 24, sellThrough: '0.2083' }] },
  } as never
}
export function emptySellThrough(): ReportDto['metrics'] {
  const m = inventoryMetrics()
  return { ...m, 'inventory.sell_through': { stamp: stamp('inventory.sell_through'), rows: [{ openingUnits: 0, additions: 0, unitsSold: 0, reversals: 0, netUnitsSold: 0, writtenOff: 0, denominator: 0, sellThrough: null }] } } as never
}
export function listingsMetrics(accounts = 2): ReportDto['metrics'] {
  const rows = [
    { accountId: rid.acc(1), providerKey: 'alpha', displayName: 'Harbour Market', eligible: 6, live: 3, pending: 1, inactive: 0, none: 2, coverage: '0.5000' },
    { accountId: rid.acc(2), providerKey: 'beta', displayName: 'Craft Corner', eligible: 6, live: 0, pending: 0, inactive: 0, none: 6, coverage: '0.0000' },
  ].slice(0, accounts)
  return { 'listings.coverage': { stamp: stamp('listings.coverage'), rows: [{ eligibleProducts: 6, uncoveredEverywhere: 3, accounts: rows }] } } as never
}
export function operationsMetrics(over: { unknownCost?: number; cost?: boolean } = {}): ReportDto['metrics'] {
  const unknownCost = over.unknownCost ?? 1
  return {
    'operations.automation': {
      stamp: stamp('operations.automation'),
      rows: [{
        jobs: { byStatus: [{ status: 'succeeded', count: 40 }, { status: 'failed', count: 2 }, { status: 'brand_new_status', count: 1 }], byType: [{ jobType: 'orders.poll_account', total: 30, failed: 1 }, { jobType: 'some.future_task', total: 3, failed: 1 }] },
        ai: {
          generations: [{ status: 'succeeded', count: 4 }, { status: 'failed', count: 1 }],
          cost: over.cost === false ? [] : [{ currency: 'EUR', micros: '12345', status: unknownCost > 0 ? 'incomplete' : 'known', counts: c({ known: 3, unknown: unknownCost }) }],
          unknownCostGenerations: unknownCost,
        },
      }],
    },
  } as never
}

export function reportFor(input: ReportInput, over: Partial<ReportDto> = {}): ReportDto {
  const ids = input.metrics ?? []
  const group = input.groupBy ?? 'none'
  const all = { ...salesMetrics(group), ...inventoryMetrics(), ...listingsMetrics(), ...operationsMetrics() } as Record<string, unknown>
  const metrics = Object.fromEntries(ids.map((id) => [id, all[id]]))
  return { asOf: AS_OF, scope: scope({ from: input.from, to: input.to, dateBasis: input.dateBasis ?? 'ordered', groupBy: group, currency: input.currency ?? null }) as never, interval, displayCurrency: 'EUR', metrics: metrics as never, ...over }
}

export function fakeReportsApi(over: Partial<ReportsApi> = {}): ReportsApi & { report: ReturnType<typeof vi.fn>; accounts: ReturnType<typeof vi.fn> } {
  return {
    report: vi.fn(async (input: ReportInput) => reportFor(input)),
    accounts: vi.fn(async () => accountChoices()),
    ...over,
  } as never
}
