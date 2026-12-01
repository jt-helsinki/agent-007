import { AlertTriangle } from '@untitledui/icons'
import { Badge } from '@/components/base/badges/badges'
import { APPROVAL_LABEL, STATE_DISPLAY } from '@/lib/listings'
import type { CellState } from '@marketplace/domain'
import type { CellDto } from '@/server/listing-dto'

/** The state of one listing on one account: text + icon + colour (never colour alone). `unknown` is a warning, never a quiet "inactive". */
export function CellStateBadge({ state }: { state: CellState }) {
  const d = STATE_DISPLAY[state]
  const Icon = d.icon
  return (
    <Badge type="pill-color" size="sm" color={d.tone} className="gap-1 whitespace-nowrap">
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {d.label}
    </Badge>
  )
}

export function ApprovalBadge({ status }: { status: CellDto['approval']['status'] }) {
  const d = APPROVAL_LABEL[status]
  return <Badge type="pill-color" size="sm" color={d.tone} className="whitespace-nowrap">{d.label}</Badge>
}

export function DriftBadge() {
  return (
    <Badge type="pill-color" size="sm" color="warning" className="gap-1 whitespace-nowrap">
      <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
      Differs from marketplace
    </Badge>
  )
}
