import { Link04 } from '@untitledui/icons'
import { Button } from '@/components/base/buttons/button'
import { formatCount } from '@/lib/format'
import { ratioPercent } from '@/lib/reports'
import type { ReportDto } from '@/server/reports-dto'
import { DataTable, MetricSection, Stat, StatGrid, Td, Th } from './report-parts'
import { EmptyState } from './states'
import { cx } from '@/utils/cx'

type Account = NonNullable<ReportDto['metrics']['listings.coverage']>['rows'][number]['accounts'][number]

const SEGMENTS = [
  { key: 'live', label: 'live', fill: 'bg-brand-solid' },
  { key: 'pending', label: 'waiting to go live', fill: 'bg-utility-yellow-500 [background-image:repeating-linear-gradient(135deg,transparent_0_3px,rgb(255_255_255/0.55)_3px_5px)]' },
  { key: 'inactive', label: 'not live', fill: 'bg-utility-neutral-500' },
  { key: 'none', label: 'no listing', fill: 'bg-utility-neutral-200' },
] as const

function Coverage({ a }: { a: Account }) {
  const total = a.eligible
  const text = SEGMENTS.map((s) => `${formatCount(a[s.key])} ${s.label}`).join(', ')
  return (
    <li className="space-y-1.5 rounded-xl border border-secondary p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-sm font-semibold text-primary [overflow-wrap:anywhere]">{a.displayName}</span>
        <span className="text-sm font-semibold text-primary tabular-nums">{ratioPercent(a.coverage) ?? <span className="italic font-normal text-tertiary">Not available</span>}</span>
      </div>
      <div aria-hidden="true" className="flex h-3 overflow-hidden rounded-sm bg-secondary">
        {total > 0 && SEGMENTS.map((s) => (a[s.key] > 0 ? <span key={s.key} className={cx('block h-3', s.fill)} style={{ width: `${(a[s.key] / total) * 100}%` }} /> : null))}
      </div>
      <p className="text-xs text-tertiary">{total === 0 ? 'No product is eligible, so there is no rate.' : `${text}, of ${formatCount(total)} products that could be listed.`}</p>
    </li>
  )
}

export function ListingsReport({ report }: { report: ReportDto }) {
  const coverage = report.metrics['listings.coverage']
  const data = coverage?.rows[0]
  if (!coverage || !data) return <EmptyState title="This report did not include the listing figures">Run it again.</EmptyState>
  return (
    <MetricSection metric="listings.coverage" description="Of the products in stock and not sold, how many are observed live on each connected marketplace. Observed state is the last check, not a live call.">
      {data.accounts.length === 0 ? (
        <EmptyState icon={Link04} title="No connected marketplace account" actions={<Button size="md" color="secondary" href="/settings">Marketplace accounts</Button>}>
          Coverage is measured per enabled marketplace account (the manual pseudo account does not count). Connect one to see it here.
        </EmptyState>
      ) : (
        <>
          <StatGrid label="Listing coverage totals">
            <Stat label="Products that could be listed" note="In stock, not sold, not archived">{formatCount(data.eligibleProducts)}</Stat>
            <Stat label="Live on no marketplace" note="Observed live on none of the accounts">{formatCount(data.uncoveredEverywhere)}</Stat>
          </StatGrid>
          <ul aria-label="Coverage by account" className="grid gap-3 md:grid-cols-2">{data.accounts.map((a) => <Coverage key={a.accountId} a={a} />)}</ul>
          <DataTable label="Listing coverage by account" caption="Products by listing state on each account" minWidth="min-w-[40rem]"
            head={<><Th>Account</Th><Th right>Could be listed</Th><Th right>Live</Th><Th right>Waiting to go live</Th><Th right>Not live</Th><Th right>No listing</Th><Th right>Coverage</Th></>}>
            {data.accounts.map((a) => (
              <tr key={a.accountId}>
                <Td rowHeader><span className="[overflow-wrap:anywhere]">{a.displayName}</span></Td>
                <Td right>{formatCount(a.eligible)}</Td><Td right>{formatCount(a.live)}</Td><Td right>{formatCount(a.pending)}</Td><Td right>{formatCount(a.inactive)}</Td><Td right>{formatCount(a.none)}</Td>
                <Td right>{ratioPercent(a.coverage) ?? <span className="italic text-tertiary">Not available</span>}</Td>
              </tr>
            ))}
          </DataTable>
        </>
      )}
    </MetricSection>
  )
}
