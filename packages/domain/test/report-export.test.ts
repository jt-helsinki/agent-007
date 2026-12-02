// Report export rules (task RPT03), pure: formula neutralisation, retention bounds, metadata and the download name.
import { describe, expect, it } from 'vitest'
import {
  EXPORT_DEFAULT_RETENTION_DAYS, EXPORT_DISCLAIMER, EXPORT_ERROR_CODES, EXPORT_ERROR_MESSAGES, exportDownloadName, exportMetadata, neutraliseCell, resolveScope, retentionDaysFrom, stripControls,
} from '../src/index.ts'

describe('neutraliseCell (OWASP formula injection)', () => {
  it.each(['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1', '\n=1', '=cmd|\' /C calc\'!A0', '-2+3', '@import'])('prefixes %j with an apostrophe', (text) => {
    expect(neutraliseCell(text)).toBe(`'${text}`)
  })
  it.each(['', 'plain', 'a=b', 'Shop A', ' =1', "'=1", '1-2', '12', 'x+y', 'é=1'])('leaves %j alone', (text) => {
    expect(neutraliseCell(text)).toBe(text)
  })
  it('strips controls that XML and PDF cannot carry, keeps tab, CR and LF', () => {
    expect(stripControls('a\u0000b\u0007c\u001Fd\te\r\nf')).toBe('a b c d\te\r\nf')
  })
})

describe('retention', () => {
  it('accepts a whole number of days from 1 to 90 and falls back to the default otherwise', () => {
    expect(retentionDaysFrom({ retentionDays: 1 })).toBe(1)
    expect(retentionDaysFrom({ retentionDays: 90 })).toBe(90)
    for (const bad of [undefined, null, 'x', {}, { retentionDays: 0 }, { retentionDays: 91 }, { retentionDays: 1.5 }, { retentionDays: '7' }, { retentionDays: -3 }, []]) expect(retentionDaysFrom(bad)).toBe(EXPORT_DEFAULT_RETENTION_DAYS)
  })
})

describe('metadata and names', () => {
  const resolved = resolveScope({ from: '2026-05-01', to: '2026-05-31' })
  if (!resolved.ok) throw new Error('fixture')
  const meta = exportMetadata({
    exportId: 'e1', format: 'csv', generatedAt: '2026-06-01T00:00:00.000Z', asOf: '2026-06-01T00:00:00.000Z', scope: resolved.scope, interval: { from: '2026-04-30T21:00:00Z', to: '2026-05-31T21:00:00Z' },
    workspaceName: 'W', metrics: [{ id: 'sales.revenue', version: 1, title: 't', time: 'interval' }, { id: 'inventory.valuation', version: 1, title: 'v', time: 'snapshot' }],
  })
  const get = (label: string) => meta.find(([l]) => l === label)?.[1]

  it('names metric ids and versions, scope, currency basis, time zone, as-of, generated-at and the disclaimer', () => {
    expect(get('Notice')).toBe(EXPORT_DISCLAIMER)
    expect(get('Metrics')).toBe('sales.revenue v1; inventory.valuation v1')
    expect(get('Time zone')).toBe('Europe/Helsinki')
    expect(get('Period (local dates, inclusive)')).toBe('2026-05-01 to 2026-05-31')
    expect(get('Currency basis')).toContain('never added together')
    expect(get('As of (UTC)')).toBe('2026-06-01T00:00:00.000Z')
    expect(get('Generated at (UTC)')).toBe('2026-06-01T00:00:00.000Z')
    expect(get('Snapshot metrics')).toContain('inventory.valuation')
  })
  it('the download name is built from the validated scope only', () => {
    expect(exportDownloadName({ from: '2026-05-01', to: '2026-05-31' }, 'xlsx')).toBe('report-2026-05-01-to-2026-05-31.xlsx')
  })
  it('every error code has a message', () => {
    for (const code of EXPORT_ERROR_CODES) expect(EXPORT_ERROR_MESSAGES[code].length).toBeGreaterThan(10)
  })
})
