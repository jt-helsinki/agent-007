// The format-neutral export document (task RPT03): what every file (CSV, XLSX, PDF) is written from. It is built from the `runReport` result and
// from nothing else, so an exported figure IS the server figure. Money is written as an exact decimal string of the row's currency (formatMoney of
// the bigint minor units: no float anywhere); a missing figure is the WORD `Unknown` (never 0) next to a status column that says known, estimated,
// incomplete or unknown. Currencies are never added: each row has its own currency. Text cells hold owner-controlled strings (account names,
// buckets) and are neutralised by the writers; numeric cells and the fixed words are not.
import { EXPORT_MAX_ROWS, exportMetadata, formatMoney, isCurrency, metricDefinition, type MetricId } from '@marketplace/domain'
import type { ReportFigure } from '@marketplace/domain'
import type { ReportRun } from '@marketplace/db'

/** `text`: owner-controlled, neutralised on write. `num`: an exact decimal or integer string (written as a number where it is safe). `word`: a fixed vocabulary word. */
export type Cell = { k: 'text'; v: string } | { k: 'num'; v: string } | { k: 'word'; v: string }
export type ExportTable = { name: string; title: string; columns: string[]; rows: Cell[][] }
export type ExportDocument = { metadata: [string, string][]; tables: ExportTable[]; rowCount: number }

export class ExportTooLargeError extends Error {
  constructor() {
    super('export has too many rows')
    this.name = 'ExportTooLargeError'
  }
}

export const UNKNOWN_WORD = 'Unknown'
export const NOT_DEFINED_WORD = 'Not defined'
const text = (v: string): Cell => ({ k: 'text', v })
const num = (v: string | number | bigint): Cell => ({ k: 'num', v: String(v) })
const word = (v: string): Cell => ({ k: 'word', v })

/** An exact amount of one currency in major units ("12.34"); an unrecognised stored currency code falls back to the minor-unit integer, labelled. */
export function amountCell(minor: bigint | null, currency: string): Cell {
  if (minor === null) return word(UNKNOWN_WORD)
  if (!isCurrency(currency)) return text(`${minor} (minor units)`)
  return num(formatMoney({ minor, currency }))
}
const figureCells = (f: ReportFigure): Cell[] => [amountCell(f.amountMinor, f.currency), word(f.status), num(f.counts.unknown + f.counts.incomplete)]
const figureColumns = (label: string): string[] => [label, `${label} status`, `${label}: orders or units missing`]
const ratioCell = (r: string | null): Cell => (r === null ? word(NOT_DEFINED_WORD) : num(r))
const bucketLabel = (bucket: string, groupBy: string): Cell => (bucket === '' ? word('All') : groupBy === 'account' ? text(`account ${bucket}`) : text(bucket))
const groupColumn = (groupBy: string): string => (groupBy === 'account' ? 'Group (account)' : groupBy === 'month' ? 'Group (month)' : 'Group')

const BUILDERS: { [K in MetricId]: (run: ReportRun) => ExportTable[] } = {
  'sales.revenue': (run) => {
    const m = run.metrics['sales.revenue']!
    const g = run.scope.groupBy
    return [{
      name: 'Sales revenue', title: 'Sales and net item revenue', columns: ['Currency', groupColumn(g), 'Orders', 'Lines', 'Units', 'Gross item revenue', ...figureColumns('Refunds'), ...figureColumns('Net item revenue')],
      rows: m.rows.map((r) => [text(r.currency), bucketLabel(r.bucket, g), num(r.orders), num(r.lines), num(r.units), amountCell(r.gross.minor, r.currency), ...figureCells(r.refunds), ...figureCells(r.netItem)]),
    }, {
      name: 'Sales revenue notes', title: 'Sales and net item revenue: exclusions', columns: ['Note', 'Count'],
      rows: [[text('Orders excluded because the paid date is missing (date basis: paid date)'), num(m.excluded.undatedOrders)]],
    }]
  },
  'sales.contribution': (run) => {
    const m = run.metrics['sales.contribution']!
    const g = run.scope.groupBy
    return [{
      name: 'Contribution', title: 'Contribution profit', columns: ['Currency', groupColumn(g), 'Orders', 'Units', 'Gross item revenue', ...figureColumns('Refunds'), ...figureColumns('Shipping'), ...figureColumns('Fees'), ...figureColumns('Adjustments'), ...figureColumns('Cost of goods sold (lines)'), 'Contribution', 'Contribution status'],
      rows: m.rows.map((r) => [
        text(r.currency), bucketLabel(r.bucket, g), num(r.orders), num(r.units), amountCell(r.gross.minor, r.currency),
        ...figureCells(r.components.refunds), ...figureCells(r.components.shipping), ...figureCells(r.components.fees), ...figureCells(r.components.adjustments), ...figureCells(r.components.costOfGoodsSold),
        amountCell(r.contribution.amount.minor, r.currency), word(r.contribution.status),
      ]),
    }]
  },
  'finance.fees_refunds': (run) => {
    const m = run.metrics['finance.fees_refunds']!
    const g = run.scope.groupBy
    return [{
      name: 'Fees and refunds', title: 'Fees and refunds', columns: ['Currency', groupColumn(g), 'Orders', 'Gross item revenue', ...figureColumns('Fees'), ...figureColumns('Refunds'), 'Refunded orders', 'Fee rate', 'Refund rate'],
      rows: m.rows.map((r) => [text(r.currency), bucketLabel(r.bucket, g), num(r.orders), amountCell(r.gross.minor, r.currency), ...figureCells(r.fees), ...figureCells(r.refunds), num(r.refundedOrders), ratioCell(r.feeRate), ratioCell(r.refundRate)]),
    }]
  },
  'inventory.valuation': (run) => {
    const m = run.metrics['inventory.valuation']!
    return [{
      name: 'Inventory valuation', title: 'Inventory valuation (as of the report instant)', columns: ['Currency', 'Products', 'Units on hand', 'Reserved units', 'Value', 'Value status', 'Products without a recorded cost', 'Units without a recorded cost'],
      rows: m.rows.map((r) => [text(r.currency), num(r.products), num(r.units), num(r.reservedUnits), amountCell(r.value.amountMinor, r.currency), word(r.value.status), num(r.unknownCost.products), num(r.unknownCost.units)]),
    }]
  },
  'inventory.age': (run) => {
    const m = run.metrics['inventory.age']!
    return [{
      name: 'Inventory age', title: 'Inventory age (days since the product record was created)', columns: ['Currency', 'Age bucket (days)', 'Products', 'Units', 'Value', 'Value status', 'Products without a recorded cost', 'Units without a recorded cost'],
      rows: m.rows.flatMap((r) => r.buckets.map((b) => [text(r.currency), text(b.bucket), num(b.products), num(b.units), amountCell(b.value.amountMinor, r.currency), word(b.value.status), num(b.unknownCost.products), num(b.unknownCost.units)])),
    }]
  },
  'inventory.sell_through': (run) => {
    const m = run.metrics['inventory.sell_through']!
    return [{
      name: 'Sell-through', title: 'Sell-through', columns: ['Opening units', 'Additions', 'Units sold', 'Reversals', 'Net units sold', 'Written off', 'Denominator', 'Sell-through'],
      rows: m.rows.map((r) => [num(r.openingUnits), num(r.additions), num(r.unitsSold), num(r.reversals), num(r.netUnitsSold), num(r.writtenOff), num(r.denominator), ratioCell(r.sellThrough)]),
    }]
  },
  'listings.coverage': (run) => {
    const m = run.metrics['listings.coverage']!
    return [{
      name: 'Listing coverage', title: 'Listing coverage (as of the report instant)', columns: ['Account', 'Provider', 'Eligible products', 'Live', 'Pending', 'Inactive', 'No listing', 'Coverage', 'Eligible products (all accounts)', 'Live nowhere'],
      rows: m.rows.flatMap((d) => d.accounts.map((a) => [text(a.displayName), text(a.providerKey), num(a.eligible), num(a.live), num(a.pending), num(a.inactive), num(a.none), ratioCell(a.coverage), num(d.eligibleProducts), num(d.uncoveredEverywhere)])),
    }]
  },
  'operations.automation': (run) => {
    const m = run.metrics['operations.automation']!
    const a = m.rows[0]
    if (!a) return []
    return [
      { name: 'Jobs by status', title: 'Background jobs created in the period, by status', columns: ['Status', 'Jobs'], rows: a.jobs.byStatus.map((r) => [text(r.status), num(r.count)]) },
      { name: 'Jobs by type', title: 'Background jobs created in the period, by type', columns: ['Job type', 'Jobs', 'Failed'], rows: a.jobs.byType.map((r) => [text(r.jobType), num(r.total), num(r.failed)]) },
      { name: 'AI generations', title: 'AI generations created in the period, by status', columns: ['Status', 'Generations'], rows: a.ai.generations.map((r) => [text(r.status), num(r.count)]) },
      {
        name: 'AI cost', title: 'AI cost in millionths of the currency (recorded costs only)', columns: ['Currency', 'Cost (millionths)', 'Cost status', 'Generations without a recorded cost'],
        rows: a.ai.cost.length > 0 ? a.ai.cost.map((c) => [text(c.currency), c.micros === null ? word(UNKNOWN_WORD) : num(c.micros), word(c.status), num(a.ai.unknownCostGenerations)]) : [[word('None'), word(UNKNOWN_WORD), word(a.ai.unknownCostGenerations > 0 ? 'unknown' : 'known'), num(a.ai.unknownCostGenerations)]],
      },
    ]
  },
}
/** Sheet names: at most 31 characters, none of `[]:*?/\`, unique (a spreadsheet refuses duplicates). The names above are fixed; this is a guard. */
export const sheetName = (name: string): string => name.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31)

export type BuildInput = { exportId: string; format: 'csv' | 'xlsx' | 'pdf'; generatedAt: string; workspaceName: string; run: ReportRun; metricIds: readonly MetricId[] }

/** Builds the document of one report run. Throws `ExportTooLargeError` over `EXPORT_MAX_ROWS` data rows. */
export function buildExportDocument(input: BuildInput): ExportDocument {
  const { run } = input
  const tables: ExportTable[] = []
  let rowCount = 0
  for (const id of input.metricIds) {
    if (!run.metrics[id]) continue
    for (const table of BUILDERS[id](run)) {
      rowCount += table.rows.length
      if (rowCount > EXPORT_MAX_ROWS) throw new ExportTooLargeError()
      tables.push(table)
    }
  }
  const metadata = exportMetadata({
    exportId: input.exportId, format: input.format, generatedAt: input.generatedAt, asOf: run.asOf, scope: run.scope, interval: run.interval, workspaceName: input.workspaceName,
    metrics: input.metricIds.filter((id) => run.metrics[id]).map((id) => ({ id, version: metricDefinition(id).version, title: metricDefinition(id).title, time: metricDefinition(id).time })),
  })
  return { metadata, tables, rowCount }
}
