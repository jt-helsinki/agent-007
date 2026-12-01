import { Badge } from '@/components/base/badges/badges'
import { connectionDisplay, environmentDisplay, healthDisplay, type Display } from '@/lib/accounts'

function DisplayBadge({ d, prefix }: { d: Display; prefix?: string }) {
  const Icon = d.icon
  return (
    <Badge type="pill-color" size="sm" color={d.tone} className="gap-1 whitespace-nowrap">
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {prefix}
      {d.label}
    </Badge>
  )
}

/** Mock, Sandbox or Live: text + icon + colour, always visible next to the account name (a live account must never look like a test one). */
export const EnvironmentBadge = ({ environment }: { environment: string }) => <DisplayBadge d={environmentDisplay(environment)} />
export const ConnectionBadge = ({ state }: { state: string }) => <DisplayBadge d={connectionDisplay(state)} />
export const HealthBadge = ({ health }: { health: string }) => <DisplayBadge d={healthDisplay(health)} prefix="Health: " />
