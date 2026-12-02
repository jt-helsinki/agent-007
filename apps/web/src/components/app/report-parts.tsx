import { HelpCircle } from '@untitledui/icons'
import { useId, type ReactNode } from 'react'
import { metricDefinition, type MetricId } from '@marketplace/domain'
import { barWidths, figureView, type FigureUnit, type FigureWire } from '@/lib/reports'
import { cx } from '@/utils/cx'

/** A report section: a heading, the metric id and VERSION that produced it (always visible, so a number can be traced to its definition), and the definition on demand. */
export function MetricSection({ metric, title, description, children, scopeNote }: { metric: MetricId; title?: string; description?: string; children: ReactNode; scopeNote?: ReactNode }) {
  const id = useId()
  const def = metricDefinition(metric)
  return (
    <section aria-labelledby={id} className="space-y-3" data-metric={metric}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={id} className="text-md font-semibold text-primary">{title ?? def.title}</h2>
        <code className="rounded-md bg-secondary px-1.5 py-0.5 text-xs text-tertiary" data-metric-version>{`${def.id} v${def.version}`}</code>
      </div>
      {description && <p className="max-w-prose text-sm text-tertiary">{description}</p>}
      {scopeNote}
      {children}
      <details className="group text-sm">
        <summary className="inline-flex min-h-6 cursor-pointer items-center rounded-md text-sm font-semibold text-brand-secondary outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2">How this is calculated</summary>
        <div className="mt-2 max-w-prose space-y-2 rounded-lg border border-secondary bg-secondary_subtle p-3 text-tertiary">
          <p>{def.definition}</p>
          <p><span className="font-semibold text-secondary">Incomplete or unknown when: </span>{def.completeness}</p>
          <p><span className="font-semibold text-secondary">Not included: </span>{def.excludes.join('; ')}.</p>
          <p>Management figures, not tax accounting. Currencies are never added together.</p>
        </div>
      </details>
    </section>
  )
}

/** An amount with its status: Unknown is words (never 0 or blank); an estimate or an incomplete sum says what is missing under the amount. */
export function FigureCell({ figure, unit, align = 'right' }: { figure: FigureWire; unit: FigureUnit; align?: 'left' | 'right' }) {
  const v = figureView(figure, unit)
  return (
    <span className={cx('inline-flex max-w-64 flex-col tabular-nums', align === 'right' ? 'items-end text-right' : 'items-start text-left')} data-figure-status={v.status}>
      <span className={cx(v.unknown && 'italic text-tertiary')}>{v.text}</span>
      {v.note && (
        <span className="inline-flex items-start gap-1 text-xs font-normal text-tertiary not-italic">
          {v.status !== 'known' && <HelpCircle className="mt-px size-3 shrink-0" aria-hidden="true" />}
          <span>{v.note}</span>
        </span>
      )}
    </span>
  )
}

/** A number with its name; the name comes first so a screen reader hears "Gross item revenue: 200.00". */
export function Stat({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  return (
    <div className="rounded-xl border border-secondary p-4">
      <dt className="text-sm text-tertiary">{label}</dt>
      <dd className="mt-1 text-lg font-semibold text-primary tabular-nums">{children}</dd>
      {note && <dd className="mt-0.5 text-xs text-tertiary">{note}</dd>}
    </div>
  )
}
export const StatGrid = ({ children, label }: { children: ReactNode; label: string }) => <dl aria-label={label} className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 lg:grid-cols-4">{children}</dl>

export type BarItem = { key: string; label: string; /** Exact signed minor units or a plain count as a decimal string; null = unknown (no bar). */ value: string | null; text: ReactNode; /** `deduction` bars point left in the text and use a different fill. */ negative?: boolean }

/**
 * A horizontal bar chart as a LIST: every bar has its label and its value as text (the text alternative is the chart itself, so nothing depends on colour or on seeing the
 * bar), a deduction carries a minus sign and the word "deduction", and an unknown value has no bar and says Unknown. Bar lengths are exact shares of the largest value.
 */
export function BarList({ title, items, caption }: { title: string; items: BarItem[]; caption?: string }) {
  const id = useId()
  const widths = barWidths(items.map((i) => i.value))
  return (
    <figure aria-labelledby={id} className="space-y-2 rounded-xl border border-secondary p-4">
      <figcaption id={id} className="text-sm font-semibold text-primary">{title}</figcaption>
      <ul className="space-y-2.5">
        {items.map((item, index) => {
          const w = widths[index] ?? null
          return (
            <li key={item.key} className="grid gap-1 sm:grid-cols-[minmax(0,12rem)_1fr_minmax(0,11rem)] sm:items-center sm:gap-3">
              <span className="text-sm text-secondary [overflow-wrap:anywhere]">{item.label}{item.negative && <span className="text-tertiary"> (deduction)</span>}</span>
              <span aria-hidden="true" className="h-3 rounded-sm bg-secondary">
                {w !== null && <span className={cx('block h-3 rounded-sm', item.negative ? 'bg-utility-neutral-500 [background-image:repeating-linear-gradient(135deg,transparent_0_3px,rgb(255_255_255/0.55)_3px_5px)]' : 'bg-brand-solid')} style={{ width: `${Math.max(w, w > 0 ? 1.5 : 0)}%` }} />}
              </span>
              <span className="text-sm font-semibold text-primary tabular-nums sm:text-right">{item.text}</span>
            </li>
          )
        })}
      </ul>
      {caption && <p className="text-xs text-tertiary">{caption}</p>}
    </figure>
  )
}

/** A table in a focusable, named scroll region (it scrolls sideways when narrow; keyboard users can reach it). */
export function DataTable({ label, caption, head, children, minWidth = 'min-w-[40rem]' }: { label: string; caption?: string; head: ReactNode; children: ReactNode; minWidth?: string }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="overflow-x-auto rounded-xl border border-secondary outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2">
      <table className={cx('w-full text-left text-sm', minWidth)}>
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead className="border-b border-secondary bg-secondary_subtle text-xs font-semibold text-quaternary"><tr>{head}</tr></thead>
        <tbody className="divide-y divide-secondary">{children}</tbody>
      </table>
    </div>
  )
}
export const Th = ({ children, right }: { children: ReactNode; right?: boolean }) => <th scope="col" className={cx('px-4 py-2.5', right && 'text-right')}>{children}</th>
export const Td = ({ children, right, rowHeader }: { children: ReactNode; right?: boolean; rowHeader?: boolean }) =>
  rowHeader ? <th scope="row" className="px-4 py-3 align-top font-semibold text-primary">{children}</th> : <td className={cx('px-4 py-3 align-top text-secondary', right && 'text-right tabular-nums')}>{children}</td>

/** The heading of one currency's block: every currency is its own block, never added to another. */
export function CurrencyHeading({ currency }: { currency: string }) {
  return <h3 className="text-sm font-semibold text-secondary" data-currency-block={currency}>{currency}<span className="font-normal text-tertiary">, shown on its own (currencies are never added together)</span></h3>
}
