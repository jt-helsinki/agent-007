import { Button } from '@/components/base/buttons/button'
import { formatCount } from '@/lib/format'
import { figureNote } from '@/lib/sales-messages'
import { COMPONENT_LABEL } from '@/lib/report-messages'
import type { ReportAccountChoice } from '@/lib/reports-api'
import { addDays, amountText, figureView, monthLabel, ratioPercent, type FigureWire } from '@/lib/reports'
import type { ReportDto } from '@/server/reports-dto'
import { EmptyState } from './states'
import { BarList, CurrencyHeading, DataTable, FigureCell, MetricSection, Stat, StatGrid, Td, Th, type BarItem } from './report-parts'
import { ReceiptCheck } from '@untitledui/icons'

type Revenue = NonNullable<ReportDto['metrics']['sales.revenue']>
type Contribution = NonNullable<ReportDto['metrics']['sales.contribution']>
type Fees = NonNullable<ReportDto['metrics']['finance.fees_refunds']>
type ContributionRow = Contribution['rows'][number]

const keyOf = (r: { currency: string; bucket: string }) => `${r.currency}|${r.bucket}`

/** The contribution total is an amount of what is recorded plus a status; the columns beside it say which part is missing. */
function ContributionCell({ row }: { row: ContributionRow }) {
  const status = row.contribution.status
  return (
    <span className="inline-flex max-w-64 flex-col items-end text-right tabular-nums" data-figure-status={status}>
      <span>{amountText(row.contribution.amount)}</span>
      {status !== 'known' && <span className="text-xs font-normal text-tertiary">{status === 'incomplete' ? 'Incomplete: at least one part is missing (see Fees, Shipping, Refunds, Cost). Only what is recorded is counted.' : figureNote(status)}</span>}
    </span>
  )
}

export function SalesReport({ report, accounts }: { report: ReportDto; accounts: ReportAccountChoice[] }) {
  const revenue = report.metrics['sales.revenue']
  const contribution = report.metrics['sales.contribution']
  const fees = report.metrics['finance.fees_refunds']
  if (!revenue || !contribution || !fees) return <EmptyState title="This report did not include the sales figures">Run it again.</EmptyState>
  const group = report.scope.groupBy
  const accountLabel = (id: string) => accounts.find((a) => a.id === id)?.label ?? 'An account that is no longer listed'
  const bucketLabel = (bucket: string) => (group === 'account' ? accountLabel(bucket) : group === 'month' ? monthLabel(bucket) : 'All orders in the period')
  const currencies = [...new Set(revenue.rows.map((r) => r.currency))]
  const undated = revenue.excluded.undatedOrders

  if (currencies.length === 0) {
    return (
      <div className="space-y-4">
        <EmptyState icon={ReceiptCheck} title="No sales in this period">
          No paid, uncancelled order matches the dates and filters. Choose a longer period or loosen the filters. Nothing is shown as zero because nothing was recorded.
        </EmptyState>
        {undated > 0 && <UndatedNote count={undated} />}
      </div>
    )
  }

  const contributionByKey = new Map(contribution.rows.map((r) => [keyOf(r), r]))
  const feesByKey = new Map(fees.rows.map((r) => [keyOf(r), r]))

  const rowsOf = (currency: string) => revenue.rows.filter((r) => r.currency === currency)
  const head = group === 'none' ? 'Group' : group === 'account' ? 'Account' : 'Month'

  return (
    <div className="space-y-8">
      {undated > 0 && <UndatedNote count={undated} />}
      <MetricSection metric="sales.revenue" description="Gross item revenue is unit price times quantity before refunds. Net item revenue adds the recorded refunds.">
        {currencies.map((currency) => {
          const rows = rowsOf(currency)
          return (
            <div key={currency} className="space-y-3">
              <CurrencyHeading currency={currency} />
              <StatGrid label={`Revenue totals in ${currency}`}>
                {rows.length === 1 ? (
                  <>
                    <Stat label="Gross item revenue">{amountText(rows[0]!.gross)}</Stat>
                    <Stat label="Refunds"><FigureCell figure={rows[0]!.refunds} unit="orders" align="left" /></Stat>
                    <Stat label="Net item revenue"><FigureCell figure={rows[0]!.netItem} unit="orders" align="left" /></Stat>
                    <Stat label="Orders, lines and units">{formatCount(rows[0]!.orders)} <span className="text-sm font-normal text-tertiary">orders, {formatCount(rows[0]!.lines)} lines, {formatCount(rows[0]!.units)} units</span></Stat>
                  </>
                ) : (
                  <Stat label="Groups" note="One row per group in the table below.">{formatCount(rows.length)}</Stat>
                )}
              </StatGrid>
              {group !== 'none' && <GroupChart rows={rows} label={bucketLabel} currency={currency} />}
            </div>
          )
        })}
      </MetricSection>

      <MetricSection metric="sales.contribution" description="Contribution is what is left after refunds, shipping, fees, other adjustments and the cost recorded at the time of each sale. Parts that are not recorded stay unknown.">
        {currencies.map((currency) => {
          const rows = rowsOf(currency)
          const first = contributionByKey.get(keyOf(rows[0]!))
          return (
            <div key={currency} className="space-y-3">
              <CurrencyHeading currency={currency} />
              {group === 'none' && first && <ComponentsChart row={first} />}
              <DataTable
                label={`Sales breakdown in ${currency}`}
                caption={`Revenue, costs and contribution in ${currency}${group === 'none' ? '' : `, ${group === 'account' ? 'by account' : 'by month'}`}`}
                minWidth="min-w-[72rem]"
                head={<><Th>{head}</Th><Th right>Orders</Th><Th right>Units</Th><Th right>Gross item revenue</Th><Th right>Refunds</Th><Th right>Net item revenue</Th><Th right>Shipping</Th><Th right>Fees</Th><Th right>Adjustments</Th><Th right>Cost of goods</Th><Th right>Contribution</Th></>}
              >
                {rows.map((r) => {
                  const c = contributionByKey.get(keyOf(r))
                  return (
                    <tr key={keyOf(r)}>
                      <Td rowHeader>
                        <span className="[overflow-wrap:anywhere]">{bucketLabel(r.bucket)}</span>
                        <DrillLink group={group} bucket={r.bucket} basis={report.scope.dateBasis} from={report.scope.from} to={report.scope.to} label={bucketLabel(r.bucket)} />
                      </Td>
                      <Td right>{formatCount(r.orders)}</Td>
                      <Td right>{formatCount(r.units)}</Td>
                      <Td right>{amountText(r.gross)}</Td>
                      <Td right><FigureCell figure={r.refunds} unit="orders" /></Td>
                      <Td right><FigureCell figure={r.netItem} unit="orders" /></Td>
                      <Td right>{c ? <FigureCell figure={c.components.shipping} unit="orders" /> : '—'}</Td>
                      <Td right>{c ? <FigureCell figure={c.components.fees} unit="orders" /> : '—'}</Td>
                      <Td right>{c ? <FigureCell figure={c.components.adjustments} unit="orders" /> : '—'}</Td>
                      <Td right>{c ? <FigureCell figure={c.components.costOfGoodsSold} unit="lines" /> : '—'}</Td>
                      <Td right>{c ? <ContributionCell row={c} /> : '—'}</Td>
                    </tr>
                  )
                })}
              </DataTable>
            </div>
          )
        })}
        {group !== 'none' && report.scope.dateBasis === 'ordered' && <p className="text-xs text-tertiary">The orders list opens with the same dates in this browser's time zone.</p>}
      </MetricSection>

      <MetricSection metric="finance.fees_refunds" description="Recorded fees and refunds against gross item revenue. A rate is shown only when every order's figure is recorded.">
        {currencies.map((currency) => (
          <div key={currency} className="space-y-3">
            <CurrencyHeading currency={currency} />
            <DataTable
              label={`Fees and refunds in ${currency}`}
              caption={`Fees, refunds and their rates in ${currency}`}
              minWidth="min-w-[44rem]"
              head={<><Th>{head}</Th><Th right>Fees</Th><Th right>Fee rate</Th><Th right>Refunds</Th><Th right>Refund rate</Th><Th right>Refunded orders</Th></>}
            >
              {rowsOf(currency).map((r) => {
                const f = feesByKey.get(keyOf(r))
                if (!f) return null
                return (
                  <tr key={keyOf(r)}>
                    <Td rowHeader><span className="[overflow-wrap:anywhere]">{bucketLabel(r.bucket)}</span></Td>
                    <Td right><FigureCell figure={f.fees} unit="orders" /></Td>
                    <Td right><Rate value={ratioPercent(f.feeRate)} /></Td>
                    <Td right><FigureCell figure={f.refunds} unit="orders" /></Td>
                    <Td right><Rate value={ratioPercent(f.refundRate)} /></Td>
                    <Td right>{formatCount(f.refundedOrders)} of {formatCount(f.orders)}</Td>
                  </tr>
                )
              })}
            </DataTable>
          </div>
        ))}
      </MetricSection>
    </div>
  )
}

function Rate({ value }: { value: string | null }) {
  if (value === null) return <span className="inline-flex flex-col items-end text-right"><span className="italic text-tertiary">Not available</span><span className="text-xs text-tertiary">Needs every figure recorded and some revenue.</span></span>
  return <span>{value}</span>
}

const UndatedNote = ({ count }: { count: number }) => (
  <p role="note" className="rounded-lg border border-secondary bg-warning-primary p-3 text-sm text-secondary">
    {formatCount(count)} paid {count === 1 ? 'order has' : 'orders have'} no payment date and {count === 1 ? 'is' : 'are'} not counted while the date basis is Payment date. Switch to Order date to include {count === 1 ? 'it' : 'them'}.
  </p>
)

function DrillLink({ group, bucket, basis, from, to, label }: { group: string; bucket: string; basis: string; from: string; to: string; label: string }) {
  if (basis !== 'ordered' || group === 'none') return null
  let range = { from, to }
  const params = new URLSearchParams()
  if (group === 'account') params.set('account', bucket)
  else if (/^\d{4}-\d{2}$/.test(bucket)) {
    const first = `${bucket}-01`
    const nextMonth = addDays(first, 31).slice(0, 8) + '01'
    const last = addDays(nextMonth, -1)
    range = { from: first < from ? from : first, to: last > to ? to : last }
    if (range.from > range.to) return null
  } else return null
  params.set('from', range.from)
  params.set('to', range.to)
  return <Button size="sm" color="link-color" className="mt-0.5 block min-h-6" href={`/sales?${params.toString()}`} aria-label={`View the orders of ${label}`}>View orders</Button>
}

function GroupChart({ rows, label, currency }: { rows: Revenue['rows']; label: (b: string) => string; currency: string }) {
  const items: BarItem[] = rows.map((r) => {
    const v = figureView(r.netItem, 'orders')
    return { key: r.bucket, label: label(r.bucket), value: r.netItem.amountMinor, text: v.unknown ? 'Unknown' : `${v.text}${v.status === 'known' ? '' : ' (incomplete)'}`, negative: r.netItem.amountMinor?.startsWith('-') ?? false }
  })
  return <BarList title={`Net item revenue in ${currency}`} items={items} caption="Bars are drawn from the recorded amount. Incomplete means some refunds are not recorded yet; Unknown has no bar." />
}

function ComponentsChart({ row }: { row: ContributionRow }) {
  const c = row.components
  const fig = (label: string, f: FigureWire, unit: 'orders' | 'lines', negative?: boolean): BarItem => {
    const v = figureView(f, unit)
    return { key: label, label, value: f.amountMinor, text: v.unknown ? 'Unknown' : `${v.text}${v.status === 'known' ? '' : ` (${v.status})`}`, negative: negative ?? f.amountMinor?.startsWith('-') ?? false }
  }
  const items: BarItem[] = [
    { key: 'gross', label: COMPONENT_LABEL.gross, value: row.gross.minor, text: amountText(row.gross) },
    fig(COMPONENT_LABEL.refunds, c.refunds, 'orders'),
    fig(COMPONENT_LABEL.shipping, c.shipping, 'orders'),
    fig(COMPONENT_LABEL.fees, c.fees, 'orders'),
    fig(COMPONENT_LABEL.adjustments, c.adjustments, 'orders'),
    { ...fig(COMPONENT_LABEL.costOfGoodsSold, c.costOfGoodsSold, 'lines', true) },
    { key: 'contribution', label: COMPONENT_LABEL.contribution, value: row.contribution.amount.minor, text: `${amountText(row.contribution.amount)}${row.contribution.status === 'known' ? '' : ` (${row.contribution.status})`}`, negative: row.contribution.amount.minor.startsWith('-') },
  ]
  return <BarList title={`From gross revenue to contribution in ${row.currency}`} items={items} caption="Every bar is also written out. Deductions are marked, and a part that is not recorded says Unknown instead of showing zero." />
}
