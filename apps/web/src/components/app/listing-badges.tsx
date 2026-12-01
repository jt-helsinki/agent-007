import { AlertTriangle } from '@untitledui/icons'
import { Badge } from '@/components/base/badges/badges'
import { approvalDisplay, stateDisplay } from '@/lib/listings'
import type { CellDto } from '@/server/listing-dto'

/** The state of one listing on one account: text + icon + colour (never colour alone). `unknown` is a warning, never a quiet "inactive". */
export function CellStateBadge({ state }: { state: string }) {
  const d = stateDisplay(state)
  const Icon = d.icon
  return (
    <Badge type="pill-color" size="sm" color={d.tone} className="gap-1 whitespace-nowrap">
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {d.label}
    </Badge>
  )
}

export function ApprovalBadge({ status }: { status: CellDto['approval']['status'] | (string & {}) }) {
  const d = approvalDisplay(status)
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
