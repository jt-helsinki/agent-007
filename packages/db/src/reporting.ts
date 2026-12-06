// Report metrics (task RPT01): the versioned SQL behind the catalog in `@marketplace/domain` (`metrics.ts`, which defines what each metric
// MEANS). Read only, every query scoped by the workspace id and parameterised (the only raw SQL text is fixed identifiers). One report is
// ONE read-consistent snapshot (REPEATABLE READ, READ ONLY) so its metrics agree with each other and carry the same as-of instant.
//
// Exactness: PostgreSQL `sum()` of bigint is numeric (no overflow, no float); every amount is cast to text and parsed as a bigint.
// Currencies are grouped, never added together. A missing figure is unknown, never zero: per ORDER (fees, refunds, shipping,
// adjustments) the rule is `summariseFigure` of `sales-ops.ts` restated in SQL (same-currency entries; an imported incomplete placeholder
// is superseded by a manual complete entry; no entry is a known zero only for refunds of an order that was not refunded and for
// adjustments); per LINE for the cost recorded at sale. Taxes are never read.
import { sql, type SQL } from 'drizzle-orm'
import {
  AGE_BUCKET_LABELS, AGE_BUCKET_LOWER_BOUNDS_DAYS, MANUAL_FINANCE_SOURCE, MANUAL_PROVIDER_KEY, METRIC_CATALOG, RATIO_SCALE, combineStatuses, decimalRatio, figureUsable, foldFigure, metricDefinition,
  resolveScope, reportDisplayCurrency, type MetricId, type MetricStamp, type ReportFigure, type ReportScope, type ScopeInput, type ScopeRefusal, type StatusCounts,
} from '@marketplace/domain'
import type { Db } from './client.ts'

/** The version of each metric THIS file implements. A test compares it with the catalog: change the SQL and the catalog version together. */
export const REPORT_IMPLEMENTATIONS: Readonly<Record<MetricId, number>> = {
  'sales.revenue': 1, 'sales.contribution': 1, 'finance.fees_refunds': 1, 'inventory.valuation': 1, 'inventory.age': 1,
  'inventory.sell_through': 1, 'listings.coverage': 1, 'operations.automation': 1,
}

export class ReportError extends Error {
  readonly code: ScopeRefusal | 'workspace_not_found'
  constructor(code: ScopeRefusal | 'workspace_not_found') {
    super(`report refused: ${code}`)
    this.name = 'ReportError'
    this.code = code
  }
}

/** An exact money amount. `currency` is the stored ISO code (not validated against the exponent table: reporting must never fail on an odd code). */
export type Amount = { readonly minor: bigint; readonly currency: string }
export type MetricResult<Row> = { readonly stamp: MetricStamp; readonly rows: readonly Row[] }

type Ctx = {
  readonly workspaceId: string
  readonly scope: ReportScope
  /** [from, to) as ISO instants in UTC. */
  readonly fromTs: string
  readonly toTs: string
  readonly asOf: string
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

const big = (value: unknown): bigint => (value === null || value === undefined ? 0n : BigInt(String(value)))
const int = (value: unknown): number => Number(value ?? 0)
const amount = (minor: bigint, currency: string): Amount => ({ minor, currency })
const counts = (row: Record<string, unknown>, prefix: string): StatusCounts => ({
  known: int(row[`${prefix}_known`]), estimated: int(row[`${prefix}_estimated`]), incomplete: int(row[`${prefix}_incomplete`]), unknown: int(row[`${prefix}_unknown`]),
})
const arrayOf = (items: readonly string[]): SQL => sql`array[${sql.join(items.map((i) => sql`${i}`), sql`, `)}]::text[]`

// ---------------------------------------------------------------------------------------------------------------------------------
// Sales base: one pass shared by sales.revenue, sales.contribution and finance.fees_refunds

const FINANCE_TYPES = ['fee', 'refund', 'shipping', 'adjustment'] as const
type FinanceType = (typeof FINANCE_TYPES)[number]

type FigureAgg = { readonly sum: bigint; readonly counts: StatusCounts }
type SalesBase = {
  readonly currency: string
  /** '' with no grouping, the account id, or `YYYY-MM` in the report time zone. */
  readonly bucket: string
  readonly orders: number
  readonly lines: number
  readonly units: number
  readonly gross: bigint
  readonly cogs: { readonly sum: bigint; readonly known: number; readonly unknown: number }
  readonly fee: FigureAgg
  readonly refund: FigureAgg
  readonly shipping: FigureAgg & { readonly collected: bigint; readonly expense: bigint }
  readonly adjustment: FigureAgg
  readonly refundedOrders: number
}

function salesBaseSql(ctx: Ctx): SQL {
  const { scope, workspaceId } = ctx
  const ts = scope.dateBasis === 'paid' ? sql`o.paid_at` : sql`o.ordered_at`
  const bucket = scope.groupBy === 'account' ? sql`o.account_id::text` : scope.groupBy === 'month' ? sql`to_char(${ts} at time zone ${scope.timezone}, 'YYYY-MM')` : sql`''::text`
  const accounts = scope.accountIds ? sql`and o.account_id::text = any(${arrayOf(scope.accountIds)})` : sql``
  const currency = scope.currency ? sql`and o.currency = ${scope.currency}` : sql``
  // The status of one finance type for one order. No entry: a known zero only where "nothing recorded" is a fact.
  const noneIsZero = (type: FinanceType): SQL => (type === 'refund' ? sql`s.payment_state = 'paid'` : type === 'adjustment' ? sql`true` : sql`false`)
  const column = (type: FinanceType): { amt: SQL; st: SQL } => {
    const f = sql.raw(`f_${type}`)
    return { amt: sql`${f}.amt`, st: sql`coalesce(${f}.st, case when ${noneIsZero(type)} then 'known' else 'unknown' end)` }
  }
  const selects = FINANCE_TYPES.map((type) => {
    const c = column(type)
    return sql`${c.amt} as ${sql.raw(type + '_amt')}, ${c.st} as ${sql.raw(type + '_st')}`
  })
  const joins = FINANCE_TYPES.map((type) => sql`left join fig ${sql.raw('f_' + type)} on ${sql.raw('f_' + type)}.order_id = s.order_id and ${sql.raw('f_' + type)}.entry_type = ${type}`)
  const aggregates = FINANCE_TYPES.map((type) => {
    const st = sql.raw(type + '_st')
    return sql`coalesce(sum(${sql.raw(type + '_amt')}), 0)::text as ${sql.raw(type + '_sum')},
      count(*) filter (where ${st} = 'known')::int as ${sql.raw(type + '_known')}, count(*) filter (where ${st} = 'estimated')::int as ${sql.raw(type + '_estimated')},
      count(*) filter (where ${st} = 'incomplete')::int as ${sql.raw(type + '_incomplete')}, count(*) filter (where ${st} = 'unknown')::int as ${sql.raw(type + '_unknown')}`
  })
  return sql`
    with sel as (
      select o.id as order_id, o.currency, o.payment_state, ${bucket} as bucket
      from customer_orders o
      where o.workspace_id = ${workspaceId}
        and o.payment_state in ('paid', 'partially_refunded', 'refunded') and o.cancellation_state <> 'cancelled'
        and ${ts} >= ${ctx.fromTs}::timestamptz and ${ts} < ${ctx.toTs}::timestamptz
        ${accounts} ${currency}
    ),
    lines as (
      select l.order_id, count(*) as n_lines, sum(l.quantity) as units, sum(l.unit_price_minor::numeric * l.quantity) as gross,
        sum(l.cost_snapshot_minor::numeric * l.quantity) filter (where l.cost_snapshot_minor is not null and l.cost_snapshot_currency = l.currency) as cost_sum,
        count(*) filter (where l.cost_snapshot_minor is not null and l.cost_snapshot_currency = l.currency) as cost_known
      from order_lines l join sel on sel.order_id = l.order_id
      where l.workspace_id = ${workspaceId}
      group by l.order_id
    ),
    fe as (
      select coalesce(f.order_id, l.order_id) as order_id, f.entry_type, f.amount_minor, f.completeness, f.source
      from financial_entries f
      left join order_lines l on l.id = f.order_line_id
      join sel on sel.order_id = coalesce(f.order_id, l.order_id) and sel.currency = f.currency
      where f.workspace_id = ${workspaceId} and f.entry_type in ('fee', 'refund', 'shipping', 'adjustment')
    ),
    settled as (select distinct order_id, entry_type from fe where source = ${MANUAL_FINANCE_SOURCE} and completeness = 'complete'),
    used as (
      select fe.* from fe
      where not (fe.completeness = 'incomplete' and fe.source <> ${MANUAL_FINANCE_SOURCE}
        and exists (select 1 from settled s where s.order_id = fe.order_id and s.entry_type = fe.entry_type))
    ),
    fig as (
      select order_id, entry_type, sum(amount_minor::numeric) as amt,
        sum(amount_minor::numeric) filter (where amount_minor > 0) as pos, sum(amount_minor::numeric) filter (where amount_minor < 0) as neg,
        case when bool_or(completeness = 'incomplete') then 'incomplete' when bool_or(completeness = 'estimated') then 'estimated' else 'known' end as st
      from used group by order_id, entry_type
    ),
    per_order as (
      select s.order_id, s.currency, s.bucket, ln.n_lines, ln.units, ln.gross, ln.cost_sum, ln.cost_known, f_shipping.pos as ship_pos, f_shipping.neg as ship_neg,
        ${sql.join(selects, sql`, `)}
      from sel s join lines ln on ln.order_id = s.order_id
      ${sql.join(joins, sql` `)}
    )
    select currency, bucket, count(*)::int as orders, sum(n_lines)::int as lines, coalesce(sum(units), 0)::int as units, coalesce(sum(gross), 0)::text as gross,
      coalesce(sum(cost_sum), 0)::text as cost_sum, coalesce(sum(cost_known), 0)::int as cost_known, (sum(n_lines) - coalesce(sum(cost_known), 0))::int as cost_unknown,
      coalesce(sum(ship_pos), 0)::text as ship_collected, coalesce(sum(ship_neg), 0)::text as ship_expense,
      count(*) filter (where refund_amt is not null and refund_amt <> 0)::int as refunded_orders,
      ${sql.join(aggregates, sql`, `)}
    from per_order
    group by currency, bucket
    order by currency, bucket`
}

async function salesBase(tx: Tx, ctx: Ctx): Promise<SalesBase[]> {
  const { rows } = await tx.execute(salesBaseSql(ctx))
  return (rows as Record<string, unknown>[]).map((r) => {
    const fig = (type: FinanceType): FigureAgg => ({ sum: big(r[`${type}_sum`]), counts: counts(r, type) })
    return {
      currency: String(r.currency), bucket: String(r.bucket), orders: int(r.orders), lines: int(r.lines), units: int(r.units), gross: big(r.gross),
      cogs: { sum: big(r.cost_sum), known: int(r.cost_known), unknown: int(r.cost_unknown) },
      fee: fig('fee'), refund: fig('refund'), shipping: { ...fig('shipping'), collected: big(r.ship_collected), expense: big(r.ship_expense) }, adjustment: fig('adjustment'),
      refundedOrders: int(r.refunded_orders),
    }
  })
}

async function undatedOrders(tx: Tx, ctx: Ctx): Promise<number> {
  if (ctx.scope.dateBasis !== 'paid') return 0
  const accounts = ctx.scope.accountIds ? sql`and o.account_id::text = any(${arrayOf(ctx.scope.accountIds)})` : sql``
  const currency = ctx.scope.currency ? sql`and o.currency = ${ctx.scope.currency}` : sql``
  const { rows } = await tx.execute(sql`
    select count(*)::int as n from customer_orders o
    where o.workspace_id = ${ctx.workspaceId} and o.payment_state in ('paid', 'partially_refunded', 'refunded') and o.cancellation_state <> 'cancelled' and o.paid_at is null ${accounts} ${currency}`)
  return int((rows[0] as { n?: unknown } | undefined)?.n)
}

const figureOf = (a: FigureAgg, currency: string): ReportFigure => foldFigure(a.sum, a.counts, currency)
const fromCounts = (known: number, unknown: number): StatusCounts => ({ known, estimated: 0, incomplete: 0, unknown })

// --- sales.revenue

export type SalesRevenueRow = {
  readonly currency: string
  readonly bucket: string
  readonly orders: number
  readonly lines: number
  readonly units: number
  /** Item revenue before refunds. Always known (the order line price). */
  readonly gross: Amount
  readonly refunds: ReportFigure
  /** Gross plus refunds. Incomplete while any refund is missing. */
  readonly netItem: ReportFigure
}
export type SalesRevenueResult = MetricResult<SalesRevenueRow> & { readonly excluded: { readonly undatedOrders: number } }

function revenueRows(base: readonly SalesBase[]): SalesRevenueRow[] {
  return base.map((b) => {
    const refunds = figureOf(b.refund, b.currency)
    const net = foldFigure(b.gross + b.refund.sum, b.refund.counts, b.currency)
    return { currency: b.currency, bucket: b.bucket, orders: b.orders, lines: b.lines, units: b.units, gross: amount(b.gross, b.currency), refunds, netItem: net }
  })
}

// --- sales.contribution

export type ContributionRow = {
  readonly currency: string
  readonly bucket: string
  readonly orders: number
  readonly units: number
  readonly gross: Amount
  /** Every component is a figure with its own status and counts: the reason a contribution is incomplete is visible, never folded away. */
  readonly components: {
    readonly refunds: ReportFigure
    readonly shipping: ReportFigure & { readonly collected: Amount; readonly expense: Amount }
    readonly fees: ReportFigure
    readonly adjustments: ReportFigure
    /** Cost recorded on the order lines at the time of the sale, times quantity. Counted per LINE. */
    readonly costOfGoodsSold: ReportFigure
  }
  /** gross + refunds + shipping + fees + adjustments - cost of goods sold, using only what is recorded. */
  readonly contribution: { readonly amount: Amount; readonly status: ReportFigure['status'] }
}

function contributionRows(base: readonly SalesBase[]): ContributionRow[] {
  return base.map((b) => {
    const c = b.currency
    const refunds = figureOf(b.refund, c)
    const fees = figureOf(b.fee, c)
    const shipping = figureOf(b.shipping, c)
    const adjustments = figureOf(b.adjustment, c)
    const cogs = foldFigure(b.cogs.sum, fromCounts(b.cogs.known, b.cogs.unknown), c)
    const total = b.gross + b.refund.sum + b.shipping.sum + b.fee.sum + b.adjustment.sum - b.cogs.sum
    return {
      currency: c, bucket: b.bucket, orders: b.orders, units: b.units, gross: amount(b.gross, c),
      components: { refunds, shipping: { ...shipping, collected: amount(b.shipping.collected, c), expense: amount(b.shipping.expense, c) }, fees, adjustments, costOfGoodsSold: cogs },
      contribution: { amount: amount(total, c), status: combineStatuses([refunds.status, shipping.status, fees.status, adjustments.status, cogs.status]) },
    }
  })
}

// --- finance.fees_refunds

export type FeesRefundsRow = {
  readonly currency: string
  readonly bucket: string
  readonly orders: number
  readonly gross: Amount
  readonly fees: ReportFigure
  readonly refunds: ReportFigure
  readonly refundedOrders: number
  /** -fees / gross as a decimal string (4 places), or null while the fee figure is incomplete or unknown or gross is zero. */
  readonly feeRate: string | null
  readonly refundRate: string | null
}

function feesRefundsRows(base: readonly SalesBase[]): FeesRefundsRow[] {
  return base.map((b) => {
    const fees = figureOf(b.fee, b.currency)
    const refunds = figureOf(b.refund, b.currency)
    return {
      currency: b.currency, bucket: b.bucket, orders: b.orders, gross: amount(b.gross, b.currency), fees, refunds, refundedOrders: b.refundedOrders,
      feeRate: figureUsable(fees) ? decimalRatio(-b.fee.sum, b.gross, RATIO_SCALE) : null,
      refundRate: figureUsable(refunds) ? decimalRatio(-b.refund.sum, b.gross, RATIO_SCALE) : null,
    }
  })
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Inventory (snapshot at the as-of instant)

export type ValuationRow = {
  readonly currency: string
  readonly products: number
  readonly units: number
  readonly reservedUnits: number
  /** Units times the recorded unit cost, over the products that have a cost. */
  readonly value: ReportFigure
  readonly unknownCost: { readonly products: number; readonly units: number }
}

function inventoryFilter(ctx: Ctx): SQL {
  const category = ctx.scope.category ? sql`and p.category = ${ctx.scope.category}` : sql``
  const currency = ctx.scope.currency ? sql`and p.currency = ${ctx.scope.currency}` : sql``
  return sql`p.workspace_id = ${ctx.workspaceId} and p.archived_at is null and p.on_hand > 0 ${category} ${currency}`
}

async function valuation(tx: Tx, ctx: Ctx): Promise<ValuationRow[]> {
  const { rows } = await tx.execute(sql`
    select p.currency, count(*)::int as products, sum(p.on_hand)::int as units, sum(p.reserved)::int as reserved,
      coalesce(sum(p.on_hand::numeric * p.cost_minor), 0)::text as value,
      count(*) filter (where p.cost_minor is not null)::int as known_products,
      count(*) filter (where p.cost_minor is null)::int as unknown_products, coalesce(sum(p.on_hand) filter (where p.cost_minor is null), 0)::int as unknown_units
    from products p where ${inventoryFilter(ctx)}
    group by p.currency order by p.currency`)
  return (rows as Record<string, unknown>[]).map((r) => ({
    currency: String(r.currency), products: int(r.products), units: int(r.units), reservedUnits: int(r.reserved),
    value: foldFigure(big(r.value), fromCounts(int(r.known_products), int(r.unknown_products)), String(r.currency)),
    unknownCost: { products: int(r.unknown_products), units: int(r.unknown_units) },
  }))
}

export type AgeBucketRow = {
  readonly bucket: (typeof AGE_BUCKET_LABELS)[number]
  readonly products: number
  readonly units: number
  readonly value: ReportFigure
  readonly unknownCost: { readonly products: number; readonly units: number }
}
export type InventoryAgeRow = { readonly currency: string; readonly buckets: readonly AgeBucketRow[] }

async function inventoryAge(tx: Tx, ctx: Ctx): Promise<InventoryAgeRow[]> {
  const bounds = sql`array[${sql.join(AGE_BUCKET_LOWER_BOUNDS_DAYS.map((b) => sql`${b}::int`), sql`, `)}]`
  const { rows } = await tx.execute(sql`
    select p.currency,
      width_bucket(((${ctx.asOf}::timestamptz at time zone ${ctx.scope.timezone})::date - (p.created_at at time zone ${ctx.scope.timezone})::date)::int, ${bounds}) as bucket,
      count(*)::int as products, sum(p.on_hand)::int as units, coalesce(sum(p.on_hand::numeric * p.cost_minor), 0)::text as value,
      count(*) filter (where p.cost_minor is not null)::int as known_products,
      count(*) filter (where p.cost_minor is null)::int as unknown_products, coalesce(sum(p.on_hand) filter (where p.cost_minor is null), 0)::int as unknown_units
    from products p where ${inventoryFilter(ctx)}
    group by p.currency, bucket order by p.currency, bucket`)
  const byCurrency = new Map<string, Map<number, Record<string, unknown>>>()
  for (const r of rows as Record<string, unknown>[]) {
    const c = String(r.currency)
    byCurrency.set(c, (byCurrency.get(c) ?? new Map()).set(int(r.bucket), r))
  }
  return [...byCurrency.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([currency, found]) => ({
    currency,
    // Every bucket is present: an empty bucket is a known zero, not a missing row.
    buckets: AGE_BUCKET_LABELS.map((label, index): AgeBucketRow => {
      const r = found.get(index)
      return {
        bucket: label, products: int(r?.products), units: int(r?.units),
        value: foldFigure(big(r?.value), fromCounts(int(r?.known_products), int(r?.unknown_products)), currency),
        unknownCost: { products: int(r?.unknown_products), units: int(r?.unknown_units) },
      }
    }),
  }))
}

// --- inventory.sell_through

export type SellThroughRow = {
  readonly openingUnits: number
  readonly additions: number
  readonly unitsSold: number
  /** Cancellation and return restocks inside the interval; they reduce units sold. */
  readonly reversals: number
  readonly netUnitsSold: number
  /** Negative adjustments and corrections: reported, not part of the ratio. */
  readonly writtenOff: number
  readonly denominator: number
  /** netUnitsSold / (openingUnits + additions), 4 places half-even; null when the denominator is zero. */
  readonly sellThrough: string | null
}

async function sellThrough(tx: Tx, ctx: Ctx): Promise<SellThroughRow> {
  const category = ctx.scope.category ? sql`and p.category = ${ctx.scope.category}` : sql``
  const inRange = sql`m.created_at >= ${ctx.fromTs}::timestamptz and m.created_at < ${ctx.toTs}::timestamptz`
  const { rows } = await tx.execute(sql`
    select
      coalesce(sum(m.on_hand_delta) filter (where m.created_at < ${ctx.fromTs}::timestamptz), 0)::text as opening,
      coalesce(sum(m.on_hand_delta) filter (where ${inRange} and m.on_hand_delta > 0 and m.reason in ('initial_stock', 'manual_adjustment', 'correction')), 0)::text as additions,
      coalesce(-sum(m.on_hand_delta) filter (where ${inRange} and m.reason = 'sale'), 0)::text as sold,
      coalesce(sum(m.on_hand_delta) filter (where ${inRange} and m.on_hand_delta > 0 and m.reason in ('cancellation', 'return_restock')), 0)::text as reversed,
      coalesce(-sum(m.on_hand_delta) filter (where ${inRange} and m.on_hand_delta < 0 and m.reason in ('manual_adjustment', 'correction')), 0)::text as written_off
    from inventory_movements m join products p on p.id = m.product_id
    where m.workspace_id = ${ctx.workspaceId} ${category}`)
  const r = (rows[0] ?? {}) as Record<string, unknown>
  const opening = big(r.opening)
  const additions = big(r.additions)
  const sold = big(r.sold)
  const reversed = big(r.reversed)
  const net = sold - reversed
  return {
    openingUnits: Number(opening), additions: Number(additions), unitsSold: Number(sold), reversals: Number(reversed), netUnitsSold: Number(net),
    writtenOff: Number(big(r.written_off)), denominator: Number(opening + additions), sellThrough: decimalRatio(net, opening + additions, RATIO_SCALE),
  }
}

// --- listings.coverage

export type CoverageRow = {
  readonly accountId: string
  readonly providerKey: string
  readonly displayName: string
  readonly eligible: number
  /** Observed active. */
  readonly live: number
  /** Wanted active, not (yet) observed active. */
  readonly pending: number
  /** A listing exists but is neither live nor wanted. */
  readonly inactive: number
  /** No listing on this account. live + pending + inactive + none = eligible. */
  readonly none: number
  readonly coverage: string | null
}
export type CoverageData = { readonly eligibleProducts: number; readonly uncoveredEverywhere: number; readonly accounts: readonly CoverageRow[] }

async function coverage(tx: Tx, ctx: Ctx): Promise<CoverageData> {
  const category = ctx.scope.category ? sql`and p.category = ${ctx.scope.category}` : sql``
  const accountFilter = ctx.scope.accountIds ? sql`and a.id::text = any(${arrayOf(ctx.scope.accountIds)})` : sql``
  const eligible = sql`p.workspace_id = ${ctx.workspaceId} and p.archived_at is null and p.on_hand > 0 and p.status <> 'SOLD' ${category}`
  const accountRows = await tx.execute(sql`
    select a.id as account_id, a.provider_key, a.display_name, count(p.id)::int as eligible,
      count(l.id) filter (where l.observed_state = 'active')::int as live,
      count(l.id) filter (where l.observed_state <> 'active' and l.desired_state = 'active')::int as pending,
      count(l.id) filter (where l.observed_state <> 'active' and l.desired_state <> 'active')::int as inactive
    from marketplace_accounts a
    left join products p on ${eligible}
    left join listings l on l.product_id = p.id and l.account_id = a.id and l.workspace_id = ${ctx.workspaceId}
    where a.workspace_id = ${ctx.workspaceId} and a.enabled and a.provider_key <> ${MANUAL_PROVIDER_KEY} ${accountFilter}
    group by a.id, a.provider_key, a.display_name order by a.provider_key, a.display_name, a.id`)
  const totals = await tx.execute(sql`
    select count(*)::int as eligible,
      count(*) filter (where not exists (
        select 1 from listings l join marketplace_accounts a on a.id = l.account_id
        where l.product_id = p.id and l.observed_state = 'active' and a.enabled and a.provider_key <> ${MANUAL_PROVIDER_KEY}))::int as uncovered
    from products p where ${eligible}`)
  const t = (totals.rows[0] ?? {}) as Record<string, unknown>
  return {
    eligibleProducts: int(t.eligible), uncoveredEverywhere: int(t.uncovered),
    accounts: (accountRows.rows as Record<string, unknown>[]).map((r) => {
      const [eligibleN, live, pending, inactive] = [int(r.eligible), int(r.live), int(r.pending), int(r.inactive)]
      return {
        accountId: String(r.account_id), providerKey: String(r.provider_key), displayName: String(r.display_name), eligible: eligibleN, live, pending, inactive,
        none: eligibleN - live - pending - inactive, coverage: decimalRatio(BigInt(live), BigInt(eligibleN), RATIO_SCALE),
      }
    }),
  }
}

// --- operations.automation

export type AutomationData = {
  readonly jobs: { readonly byStatus: readonly { readonly status: string; readonly count: number }[]; readonly byType: readonly { readonly jobType: string; readonly total: number; readonly failed: number }[] }
  readonly ai: {
    readonly generations: readonly { readonly status: string; readonly count: number }[]
    /** Recorded cost in millionths of the currency, per currency. `micros` is null only when nothing is recorded. */
    readonly cost: readonly { readonly currency: string; readonly micros: bigint | null; readonly status: ReportFigure['status']; readonly counts: StatusCounts }[]
    /** Succeeded generations without a recorded cost: unknown, never costed at zero. */
    readonly unknownCostGenerations: number
  }
}

async function automation(tx: Tx, ctx: Ctx): Promise<AutomationData> {
  const jobWindow = sql`workspace_id = ${ctx.workspaceId} and created_at >= ${ctx.fromTs}::timestamptz and created_at < ${ctx.toTs}::timestamptz`
  const byStatus = await tx.execute(sql`select status, count(*)::int as n from job_records where ${jobWindow} group by status order by status`)
  const byType = await tx.execute(sql`select job_type, count(*)::int as total, count(*) filter (where status = 'failed')::int as failed from job_records where ${jobWindow} group by job_type order by job_type limit 200`)
  const ai = await tx.execute(sql`
    select status, count(*)::int as n from ai_generations where ${jobWindow} group by status order by status`)
  const cost = await tx.execute(sql`
    select cost_currency as currency, sum(cost_micros)::text as micros, count(*)::int as n from ai_generations
    where ${jobWindow} and status = 'succeeded' and cost_micros is not null group by cost_currency order by cost_currency`)
  const unknown = await tx.execute(sql`select count(*)::int as n from ai_generations where ${jobWindow} and status = 'succeeded' and cost_micros is null`)
  const unknownN = int((unknown.rows[0] as { n?: unknown } | undefined)?.n)
  const costRows = (cost.rows as Record<string, unknown>[]).map((r) => {
    const figure = foldFigure(big(r.micros), fromCounts(int(r.n), unknownN), String(r.currency))
    return { currency: String(r.currency), micros: figure.amountMinor, status: figure.status, counts: figure.counts }
  })
  return {
    jobs: {
      byStatus: (byStatus.rows as Record<string, unknown>[]).map((r) => ({ status: String(r.status), count: int(r.n) })),
      byType: (byType.rows as Record<string, unknown>[]).map((r) => ({ jobType: String(r.job_type), total: int(r.total), failed: int(r.failed) })),
    },
    ai: { generations: (ai.rows as Record<string, unknown>[]).map((r) => ({ status: String(r.status), count: int(r.n) })), cost: costRows, unknownCostGenerations: unknownN },
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The report: one snapshot, a shared as-of, a version stamp on every metric

export type ReportMetrics = {
  'sales.revenue': SalesRevenueResult
  'sales.contribution': MetricResult<ContributionRow>
  'finance.fees_refunds': MetricResult<FeesRefundsRow>
  'inventory.valuation': MetricResult<ValuationRow>
  'inventory.age': MetricResult<InventoryAgeRow>
  'inventory.sell_through': MetricResult<SellThroughRow>
  'listings.coverage': MetricResult<CoverageData>
  'operations.automation': MetricResult<AutomationData>
}

export type ReportRun = {
  readonly asOf: string
  readonly scope: ReportScope
  /** The instants the local dates resolved to ([from, to), UTC). */
  readonly interval: { readonly from: string; readonly to: string }
  /** The workspace default currency (or EUR) for a screen that needs to show one first. A presentation default, never a conversion. */
  readonly displayCurrency: string
  readonly metrics: Partial<ReportMetrics>
}

/**
 * Runs the requested metrics (default: all) in ONE read-only REPEATABLE READ transaction. The workspace comes from the caller (a server
 * function's `context.workspace`), never from input. `scope.timezone` defaults to the workspace's configured time zone, else
 * Europe/Helsinki (decision #17). Throws `ReportError` for a scope that fails validation.
 */
export async function runReport(db: Db, workspaceId: string, input: ScopeInput, metricIds: readonly MetricId[] = METRIC_CATALOG.map((m) => m.id)): Promise<ReportRun> {
  return db.transaction(async (tx) => {
    // Task H05: PostgreSQL's JIT compiler costs ~0.5 s per sales query on the 10k-product / 15k-order fixture (16 ms with it off): the CTE chain is estimated above
    // jit_above_cost, but the rows are few. Off for THIS transaction only (docs/performance.md); every other statement keeps the server's setting.
    await tx.execute(sql`set local jit = off`)
    const { rows: snapshot } = await tx.execute(sql`select statement_timestamp() as now, (select timezone from workspaces where id = ${workspaceId}) as tz, (select default_currency from workspaces where id = ${workspaceId}) as cur, exists(select 1 from workspaces where id = ${workspaceId}) as found`)
    const head = snapshot[0] as { now: Date; tz: string | null; cur: string | null; found: boolean }
    if (!head.found) throw new ReportError('workspace_not_found')
    const resolved = resolveScope(input, { timezone: head.tz })
    if (!resolved.ok) throw new ReportError(resolved.code)
    const scope = resolved.scope
    const asOf = new Date(head.now).toISOString()
    const { rows: bounds } = await tx.execute(sql`
      select to_char(((${scope.from}::date)::timestamp at time zone ${scope.timezone}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as from_ts,
             to_char((((${scope.to}::date + 1)::timestamp) at time zone ${scope.timezone}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as to_ts`)
    const interval = { from: String((bounds[0] as { from_ts: string }).from_ts), to: String((bounds[0] as { to_ts: string }).to_ts) }
    const ctx: Ctx = { workspaceId, scope, fromTs: interval.from, toTs: interval.to, asOf }

    const wanted = new Set(metricIds)
    const stamp = (id: MetricId): MetricStamp => ({
      metricId: id, metricVersion: metricDefinition(id).version, asOf, scope, interval: metricDefinition(id).time === 'interval' ? interval : null,
    })
    const metrics: Partial<ReportMetrics> = {}
    const needsSales = (['sales.revenue', 'sales.contribution', 'finance.fees_refunds'] as const).some((id) => wanted.has(id))
    const base = needsSales ? await salesBase(tx, ctx) : []
    if (wanted.has('sales.revenue')) metrics['sales.revenue'] = { stamp: stamp('sales.revenue'), rows: revenueRows(base), excluded: { undatedOrders: await undatedOrders(tx, ctx) } }
    if (wanted.has('sales.contribution')) metrics['sales.contribution'] = { stamp: stamp('sales.contribution'), rows: contributionRows(base) }
    if (wanted.has('finance.fees_refunds')) metrics['finance.fees_refunds'] = { stamp: stamp('finance.fees_refunds'), rows: feesRefundsRows(base) }
    if (wanted.has('inventory.valuation')) metrics['inventory.valuation'] = { stamp: stamp('inventory.valuation'), rows: await valuation(tx, ctx) }
    if (wanted.has('inventory.age')) metrics['inventory.age'] = { stamp: stamp('inventory.age'), rows: await inventoryAge(tx, ctx) }
    if (wanted.has('inventory.sell_through')) metrics['inventory.sell_through'] = { stamp: stamp('inventory.sell_through'), rows: [await sellThrough(tx, ctx)] }
    if (wanted.has('listings.coverage')) metrics['listings.coverage'] = { stamp: stamp('listings.coverage'), rows: [await coverage(tx, ctx)] }
    if (wanted.has('operations.automation')) metrics['operations.automation'] = { stamp: stamp('operations.automation'), rows: [await automation(tx, ctx)] }
    return { asOf, scope, interval, displayCurrency: reportDisplayCurrency(head.cur), metrics }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}
