import { Badge } from '@/components/base/badges/badges'
import { figureView } from '@/lib/sales'
import { cancellationDisplay, conflictDisplay, fulfilmentDisplay, matchDisplay, paymentDisplay, syncDisplay, type Display } from '@/lib/sales-messages'
import type { FigureDto } from '@/server/sales-dto'
import { cx } from '@/utils/cx'

/** Text + icon + colour for a state (never colour alone). A value this build does not know is a warning that says "not confirmed". */
export function DisplayBadge({ d }: { d: Display }) {
  const Icon = d.icon
  return (
    <Badge type="pill-color" size="sm" color={d.tone} className="gap-1 whitespace-nowrap">
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {d.label}
    </Badge>
  )
}
export const PaymentBadge = ({ state }: { state: string }) => <DisplayBadge d={paymentDisplay(state)} />
export const CancellationBadge = ({ state }: { state: string }) => <DisplayBadge d={cancellationDisplay(state)} />
export const FulfilmentBadge = ({ state }: { state: string }) => <DisplayBadge d={fulfilmentDisplay(state)} />
export const MatchBadge = ({ state }: { state: string }) => <DisplayBadge d={matchDisplay(state)} />
export const ConflictBadge = ({ status }: { status: string }) => <DisplayBadge d={conflictDisplay(status)} />
export const SyncBadge = ({ state }: { state: string }) => <DisplayBadge d={syncDisplay(state)} />

/** An amount with its status: "Unknown" is words (never 0 or blank), an estimate or an incomplete sum says so under the amount. */
export function Figure({ figure, locale, className }: { figure: FigureDto; locale?: string; className?: string }) {
  const v = figureView(figure, locale)
  return (
    <span className={cx('inline-flex flex-col whitespace-nowrap tabular-nums', className)}>
      <span className={v.unknown ? 'text-tertiary italic' : undefined}>{v.text}</span>
      {v.note && !(v.unknown && v.text === 'Unknown') && <span className="text-xs text-tertiary not-italic">{v.note}</span>}
    </span>
  )
}
