import { PackageCheck } from '@untitledui/icons'
import { formatCount } from '@/lib/format'
import { ratioPercent } from '@/lib/reports'
import type { ReportDto } from '@/server/reports-dto'
import { BarList, CurrencyHeading, DataTable, FigureCell, MetricSection, Stat, StatGrid, Td, Th, type BarItem } from './report-parts'
import { EmptyState } from './states'

const SNAPSHOT = (asOf: string, fmt: (iso: string) => string) => <p className="text-sm text-tertiary" data-snapshot-note>Stock now, as of {fmt(asOf)}. The period does not apply to this figure; valued at the current recorded cost.</p>

export function InventoryReport({ report, when }: { report: ReportDto; when: (iso: string) => string }) {
  const valuation = report.metrics['inventory.valuation']
  const age = report.metrics['inventory.age']
  const sell = report.metrics['inventory.sell_through']
  if (!valuation || !age || !sell) return <EmptyState title="This report did not include the inventory figures">Run it again.</EmptyState>
  const s = sell.rows[0]
  const pct = s ? ratioPercent(s.sellThrough) : null
  const sellItems: BarItem[] = s ? [
    { key: 'open', label: 'On hand at the start', value: String(s.openingUnits), text: `${formatCount(s.openingUnits)} units` },
    { key: 'add', label: 'Added (starting stock and corrections up)', value: String(s.additions), text: `${formatCount(s.additions)} units` },
    { key: 'sold', label: 'Sold', value: String(s.unitsSold), text: `${formatCount(s.unitsSold)} units` },
    { key: 'rev', label: 'Put back after cancellations or returns', value: String(s.reversals), text: `${formatCount(s.reversals)} units` },
    { key: 'off', label: 'Written off (corrections down)', value: String(s.writtenOff), text: `${formatCount(s.writtenOff)} units`, negative: true },
  ] : []
  return (
    <div className="space-y-8">
      <MetricSection metric="inventory.valuation" scopeNote={SNAPSHOT(valuation.stamp.asOf, when)} description="Units on hand times the recorded unit cost. A product with stock and no recorded cost is counted separately, never valued at zero.">
        {valuation.rows.length === 0 ? (
          <EmptyState icon={PackageCheck} title="No stock to value">No product with stock matches these filters.</EmptyState>
        ) : valuation.rows.map((r) => (
          <div key={r.currency} className="space-y-3">
            <CurrencyHeading currency={r.currency} />
            <StatGrid label={`Inventory value in ${r.currency}`}>
              <Stat label="Value at recorded cost"><FigureCell figure={r.value} unit="products" align="left" /></Stat>
              <Stat label="Units on hand" note={r.reservedUnits > 0 ? `${formatCount(r.reservedUnits)} reserved (still yours, included)` : undefined}>{formatCount(r.units)}</Stat>
              <Stat label="Products">{formatCount(r.products)}</Stat>
              <Stat label="Cost not recorded" note={r.unknownCost.products > 0 ? 'Not valued, not counted as zero.' : undefined}>{formatCount(r.unknownCost.products)} <span className="text-sm font-normal text-tertiary">products, {formatCount(r.unknownCost.units)} units</span></Stat>
            </StatGrid>
          </div>
        ))}
      </MetricSection>

      <MetricSection metric="inventory.age" scopeNote={SNAPSHOT(age.stamp.asOf, when)} description="How long stock has been on the books, from the day the product record was created (the purchase date is not recorded).">
        {age.rows.length === 0 ? <p className="text-sm text-tertiary">No stock, so no ages.</p> : age.rows.map((r) => (
          <div key={r.currency} className="space-y-3">
            <CurrencyHeading currency={r.currency} />
            <BarList title={`Units on hand by age in ${r.currency}`} items={r.buckets.map((b) => ({ key: b.bucket, label: `${b.bucket} days`, value: String(b.units), text: `${formatCount(b.units)} units` }))} />
            <DataTable label={`Inventory age in ${r.currency}`} caption={`Units, products and value by age bucket in ${r.currency}`} minWidth="min-w-[36rem]"
              head={<><Th>Age</Th><Th right>Products</Th><Th right>Units</Th><Th right>Value at recorded cost</Th><Th right>Cost not recorded</Th></>}>
              {r.buckets.map((b) => (
                <tr key={b.bucket}>
                  <Td rowHeader>{b.bucket} days</Td>
                  <Td right>{formatCount(b.products)}</Td>
                  <Td right>{formatCount(b.units)}</Td>
                  <Td right><FigureCell figure={b.value} unit="products" /></Td>
                  <Td right>{formatCount(b.unknownCost.products)} products, {formatCount(b.unknownCost.units)} units</Td>
                </tr>
              ))}
            </DataTable>
          </div>
        ))}
      </MetricSection>

      <MetricSection metric="inventory.sell_through" description="Units sold as a share of what was on hand at the start plus what was added, from the stock ledger. Write-offs are shown but are not in the rate.">
        {!s ? <p className="text-sm text-tertiary">No figures.</p> : (
          <>
            <StatGrid label="Sell-through">
              <Stat label="Sell-through" note={pct === null ? 'Not available: nothing was on hand at the start and nothing was added, so there is nothing to divide by.' : `${formatCount(s.netUnitsSold)} sold of ${formatCount(s.denominator)}`}>
                {pct === null ? <span className="italic text-tertiary">Not available</span> : pct}
              </Stat>
              <Stat label="Net units sold" note={s.reversals > 0 ? `${formatCount(s.unitsSold)} sold, ${formatCount(s.reversals)} put back` : undefined}>{formatCount(s.netUnitsSold)}</Stat>
              <Stat label="On hand at the start">{formatCount(s.openingUnits)}</Stat>
              <Stat label="Added in the period">{formatCount(s.additions)}</Stat>
            </StatGrid>
            <BarList title="Units in the period" items={sellItems} />
          </>
        )}
      </MetricSection>
    </div>
  )
}
