// Metric catalog (task RPT01): the contract, scope validation, the figure fold ("unknown, never zero") and exact decimals.
import { describe, expect, it } from 'vitest'
import {
  AGE_BUCKET_LABELS, AGE_BUCKET_LOWER_BOUNDS_DAYS, METRIC_CATALOG, METRIC_IDS, REPORT_DEFAULT_CURRENCY, REPORT_DEFAULT_TIMEZONE, ageBucketIndex, combineStatuses, decimalRatio, foldFigure,
  isMetricId, isValidTimeZone, localDateNumber, metricDefinition, reportDisplayCurrency, resolveScope, toWire,
} from '../src/index.ts'

const C = { known: 0, estimated: 0, incomplete: 0, unknown: 0 }

describe('catalog', () => {
  it('has one well-formed, versioned definition per id, in the same order as METRIC_IDS', () => {
    expect(METRIC_CATALOG.map((m) => m.id)).toEqual([...METRIC_IDS])
    for (const m of METRIC_CATALOG) {
      expect(Number.isInteger(m.version) && m.version >= 1).toBe(true)
      expect(m.definition.length).toBeGreaterThan(40)
      expect(m.completeness.length).toBeGreaterThan(10)
      expect(m.inputs.length).toBeGreaterThan(0)
      expect(metricDefinition(m.id)).toBe(m)
    }
    expect(new Set(METRIC_IDS).size).toBe(METRIC_IDS.length)
  })
  it('states the shared rules: tax excluded, per currency, missing is never zero', () => {
    for (const id of ['sales.revenue', 'sales.contribution', 'finance.fees_refunds'] as const) {
      expect(metricDefinition(id).currencyBasis).toBe('per_currency')
      expect(metricDefinition(id).excludes).toContain('tax')
    }
    expect(metricDefinition('sales.contribution').definition).toMatch(/recorded ON THE ORDER LINE at the time of the sale/)
    expect(metricDefinition('inventory.sell_through').currencyBasis).toBe('none')
  })
  it('knows its ids', () => {
    expect(isMetricId('sales.revenue')).toBe(true)
    expect(isMetricId('sales.nope')).toBe(false)
    expect(isMetricId(5)).toBe(false)
    expect(() => metricDefinition('x' as never)).toThrow(/unknown metric/)
  })
})

describe('scope', () => {
  const ok = { from: '2026-05-01', to: '2026-05-31' }
  it('defaults to Europe/Helsinki, ordered basis, no grouping (decision #17)', () => {
    const r = resolveScope(ok)
    expect(r).toEqual({ ok: true, scope: { timezone: REPORT_DEFAULT_TIMEZONE, from: '2026-05-01', to: '2026-05-31', dateBasis: 'ordered', currency: null, accountIds: null, category: null, groupBy: 'none' } })
    expect(REPORT_DEFAULT_CURRENCY).toBe('EUR')
  })
  it('uses the workspace time zone when configured, an explicit one over it', () => {
    expect(resolveScope(ok, { timezone: 'UTC' })).toMatchObject({ ok: true, scope: { timezone: 'UTC' } })
    expect(resolveScope({ ...ok, timezone: 'America/New_York' }, { timezone: 'UTC' })).toMatchObject({ ok: true, scope: { timezone: 'America/New_York' } })
  })
  it('refuses what is invalid, with a code', () => {
    const code = (input: Parameters<typeof resolveScope>[0]) => { const r = resolveScope(input); return r.ok ? 'ok' : r.code }
    expect(code({ ...ok, timezone: 'Mars/Base' })).toBe('invalid_timezone')
    expect(code({ ...ok, timezone: "x'; drop table" })).toBe('invalid_timezone')
    expect(code({ from: '2026-02-30', to: '2026-03-01' })).toBe('invalid_date')
    expect(code({ from: '2026-5-1', to: '2026-05-02' })).toBe('invalid_date')
    expect(code({ from: '2026-05-02', to: '2026-05-01' })).toBe('range_reversed')
    expect(code({ from: '2000-01-01', to: '2026-01-01' })).toBe('range_too_long')
    expect(code({ ...ok, dateBasis: 'shipped' })).toBe('invalid_date_basis')
    expect(code({ ...ok, currency: 'XXX' })).toBe('invalid_currency')
    expect(code({ ...ok, currency: 'eur' })).toBe('invalid_currency')
    expect(code({ ...ok, accountIds: ['nope'] })).toBe('invalid_account')
    expect(code({ ...ok, groupBy: 'sku' })).toBe('invalid_group')
    expect(code({ ...ok, category: '' })).toBe('invalid_category')
    expect(code({ ...ok, category: 'x'.repeat(201) })).toBe('invalid_category')
  })
  it('normalises account ids (sorted, unique) and accepts a single day', () => {
    const a = '11111111-1111-4111-8111-111111111111'
    const b = '00000000-0000-4000-8000-000000000000'
    expect(resolveScope({ from: '2026-05-01', to: '2026-05-01', accountIds: [a, b, a] })).toMatchObject({ ok: true, scope: { accountIds: [b, a] } })
    expect(resolveScope({ ...ok, accountIds: [] })).toMatchObject({ ok: true, scope: { accountIds: null } })
  })
  it('validates real calendar dates and zones', () => {
    expect(localDateNumber('2024-02-29')).not.toBeNull()
    expect(localDateNumber('2026-02-29')).toBeNull()
    expect(localDateNumber('2026-13-01')).toBeNull()
    expect(isValidTimeZone('Europe/Helsinki')).toBe(true)
    expect(isValidTimeZone('')).toBe(false)
    expect(isValidTimeZone(5)).toBe(false)
  })
  it('shows a display currency that is only a default', () => {
    expect(reportDisplayCurrency('SEK')).toBe('SEK')
    expect(reportDisplayCurrency(null)).toBe('EUR')
    expect(reportDisplayCurrency('ZZZ')).toBe('EUR')
  })
})

describe('foldFigure: unknown is never zero', () => {
  it('an empty selection is a known zero', () => {
    expect(foldFigure(0n, C, 'EUR')).toMatchObject({ status: 'known', amountMinor: 0n })
  })
  it('all unknown: unknown with no amount', () => {
    expect(foldFigure(0n, { ...C, unknown: 3 }, 'EUR')).toMatchObject({ status: 'unknown', amountMinor: null })
  })
  it('some unknown or incomplete: incomplete, with the recorded amount', () => {
    expect(foldFigure(-500n, { ...C, known: 2, unknown: 1 }, 'EUR')).toMatchObject({ status: 'incomplete', amountMinor: -500n })
    expect(foldFigure(-500n, { ...C, known: 2, incomplete: 1 }, 'EUR')).toMatchObject({ status: 'incomplete', amountMinor: -500n })
  })
  it('estimated stays estimated, known stays known; a known zero is a number, not unknown', () => {
    expect(foldFigure(10n, { ...C, known: 1, estimated: 1 }, 'EUR').status).toBe('estimated')
    expect(foldFigure(0n, { ...C, known: 4 }, 'EUR')).toMatchObject({ status: 'known', amountMinor: 0n })
  })
  it('combines component statuses', () => {
    expect(combineStatuses(['known', 'known'])).toBe('known')
    expect(combineStatuses(['known', 'estimated'])).toBe('estimated')
    expect(combineStatuses(['known', 'unknown'])).toBe('incomplete')
    expect(combineStatuses(['estimated', 'incomplete'])).toBe('incomplete')
    expect(combineStatuses([])).toBe('known')
  })
})

describe('decimalRatio', () => {
  it('is exact, half-even and signed', () => {
    expect(decimalRatio(1n, 3n)).toBe('0.3333')
    expect(decimalRatio(2n, 3n)).toBe('0.6667')
    expect(decimalRatio(5n, 8n)).toBe('0.6250')
    expect(decimalRatio(1n, 32n, 2)).toBe('0.03') // 0.03125: not a tie at 2 places
    expect(decimalRatio(5n, 16n, 2)).toBe('0.31') // 0.3125
    expect(decimalRatio(1n, 8n, 2)).toBe('0.12') // 0.125 is a tie: even neighbour
    expect(decimalRatio(3n, 8n, 2)).toBe('0.38') // 0.375 is a tie: even neighbour
    expect(decimalRatio(-1n, 20n)).toBe('-0.0500')
    expect(decimalRatio(0n, 7n)).toBe('0.0000')
    expect(decimalRatio(7n, 7n, 0)).toBe('1')
    expect(decimalRatio(12n, 5n)).toBe('2.4000')
  })
  it('is null (not zero) without a positive denominator', () => {
    expect(decimalRatio(1n, 0n)).toBeNull()
    expect(decimalRatio(1n, -2n)).toBeNull()
  })
  it('does not lose precision on huge values', () => {
    expect(decimalRatio(9_000_000_000_000_000_001n, 9_000_000_000_000_000_000n, 4)).toBe('1.0000')
    expect(decimalRatio(4_500_000_000_000_000_000n, 9_000_000_000_000_000_000n)).toBe('0.5000')
  })
})

describe('age buckets', () => {
  it('maps whole days to the five buckets', () => {
    expect(AGE_BUCKET_LABELS).toHaveLength(AGE_BUCKET_LOWER_BOUNDS_DAYS.length + 1)
    const idx = [-3, 0, 30, 31, 90, 91, 180, 181, 365, 366, 5000].map(ageBucketIndex)
    expect(idx).toEqual([0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4])
  })
})

describe('toWire', () => {
  it('turns bigint into decimal strings and dates into ISO, recursively, and keeps everything else', () => {
    const wire = toWire({ a: 9_223_372_036_854_775_807n, d: new Date('2026-05-01T00:00:00Z'), n: [1n, { x: null, y: 'z', t: true }] })
    expect(wire).toEqual({ a: '9223372036854775807', d: '2026-05-01T00:00:00.000Z', n: ['1', { x: null, y: 'z', t: true }] })
    expect(() => JSON.stringify({ a: 1n })).toThrow()
    expect(JSON.stringify(wire)).toContain('"9223372036854775807"')
  })
})
