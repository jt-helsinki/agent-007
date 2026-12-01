import { AlertCircle, LinkExternal01 } from '@untitledui/icons'
import { useId, type ReactNode } from 'react'
import { Button } from '@/components/base/buttons/button'
import { Checkbox } from '@/components/base/checkbox/checkbox'
import { formatDateTime, formatPrice } from '@/lib/format'
import { commandLabel, errorText } from '@/lib/listing-messages'
import { ACTION_LABEL, COMMAND_OF_ACTION, desiredLabel, inlineActions, isListingCommand, isSelectable, stateDisplay, type Target } from '@/lib/listings'
import type { CellActionDto, CellDto } from '@/server/listing-dto'
import type { ListingCommand } from '@marketplace/domain'
import { ApprovalBadge, CellStateBadge, DriftBadge } from './listing-badges'

export type CellHandlers = {
  selected: boolean
  onSelect: (target: Target, on: boolean) => void
  onOpenChannel: (target: Target) => void
  onCommand: (command: ListingCommand, targets: Target[]) => void
  onPrepare: (target: Target) => void
  preparing?: boolean
}

const OPEN_INTENT: Record<string, string> = { pending: 'queued', in_progress: 'in progress', uncertain: 'being checked, the outcome is not known yet' }

/**
 * One listing on one account: state, wanted state, price, quantity, last confirmation, external link, last error (the sentence for its
 * code, never raw text), drift, approval and the actions the server allows. A blocked action stays visible with its REASON in words.
 */
export function ListingCell({ cell, target, handlers, timeZone, locale }: { cell: CellDto; target: Target; handlers: CellHandlers; timeZone?: string | null; locale?: string }) {
  const id = useId()
  const { allowed, blocked } = inlineActions(cell)
  const prepared = cell.listingId !== null
  const intent = cell.lastIntent && Object.hasOwn(OPEN_INTENT, cell.lastIntent.status) ? cell.lastIntent : null

  function press(action: CellActionDto) {
    if (action.action === 'prepare') return handlers.onPrepare(target)
    if (action.action === 'approve') return handlers.onOpenChannel(target)
    if (action.action === 'retry') return isListingCommand(action.command) ? handlers.onCommand(action.command, [target]) : undefined
    const command = COMMAND_OF_ACTION[action.action]
    if (command) handlers.onCommand(command, [target])
  }

  const button = (action: CellActionDto, disabledReason?: string, index?: number) => {
    if (action.action === 'open') {
      // Only an ALLOWED open with a web address is a link; a blocked one shows its reason in the list below and never a live link.
      return !disabledReason && cell.externalUrl && /^https?:\/\//i.test(cell.externalUrl) ? (
        <a key="open" href={cell.externalUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-6 items-center gap-1 rounded py-1 text-sm font-semibold text-brand-secondary outline-focus-ring hover:text-brand-secondary_hover focus-visible:outline-2 focus-visible:outline-offset-2">
          {ACTION_LABEL.open}<span className="sr-only"> ({target.label}, opens in a new tab)</span><LinkExternal01 className="size-4" aria-hidden="true" />
        </a>
      ) : null
    }
    const label = action.action === 'retry' && action.command ? `Retry ${commandLabel(action.command).toLowerCase()}` : ACTION_LABEL[action.action]
    return (
      <Button
        key={action.action}
        size="sm"
        color={action.action === 'delist' ? 'secondary-destructive' : 'secondary'}
        isDisabled={Boolean(disabledReason)}
        isLoading={action.action === 'prepare' && handlers.preparing}
        aria-label={`${label} ${target.label}`}
        aria-describedby={disabledReason ? `${id}-why-${index}` : undefined}
        onPress={() => press(action)}
      >
        {label}
      </Button>
    )
  }

  return (
    <div className="min-w-0 space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {isSelectable(cell) && (
          <Checkbox size="sm" className="-m-1 p-1" aria-label={`Select ${target.label}`} isSelected={handlers.selected} onChange={(on) => handlers.onSelect(target, on)} />
        )}
        <CellStateBadge state={cell.state} />
        {cell.drift && <DriftBadge />}
      </div>

      {stateDisplay(cell.state).note && <p className="text-xs text-secondary">{stateDisplay(cell.state).note}</p>}
      {cell.desiredDiffers && <p className="text-xs text-secondary">{desiredLabel(cell.desiredState)}</p>}
      {intent && cell.lastIntent && <p className="text-xs text-secondary">{commandLabel(cell.lastIntent.command)} {OPEN_INTENT[intent.status]}.</p>}
      {cell.state === 'failed' && !cell.lastError && <p className="text-xs text-error-primary">The last operation failed.</p>}
      {cell.lastError && (
        <p className="flex items-start gap-1.5 text-xs text-error-primary">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{errorText(cell.lastError)}</span>
        </p>
      )}

      {prepared && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs tabular-nums">
          <dt className="text-tertiary">Price</dt>
          <dd className="text-primary">{formatPrice(cell.price, locale)}{cell.priceOverridden && <span className="ml-1 text-tertiary">(overridden)</span>}</dd>
          <dt className="text-tertiary">Quantity</dt>
          <dd className="text-primary">Offered {cell.quantity.offered}, on marketplace {cell.quantity.observed ?? 'not known'}</dd>
          <dt className="text-tertiary">Confirmed</dt>
          <dd className="text-primary">{cell.lastObservedAt ? <time dateTime={cell.lastObservedAt}>{formatDateTime(cell.lastObservedAt, locale, timeZone)}</time> : 'never'}</dd>
          {cell.externalListingId && (<><dt className="text-tertiary">Listing id</dt><dd className="break-all text-primary">{cell.externalListingId}</dd></>)}
        </dl>
      )}
      {prepared && <div className="flex flex-wrap items-center gap-1.5"><ApprovalBadge status={cell.approval.status} />{cell.approval.revisionNumber !== null && <span className="text-xs text-tertiary">revision {cell.approval.revisionNumber}</span>}</div>}

      {(allowed.length > 0 || blocked.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {allowed.map((a) => button(a))}
          {blocked.map((a, i) => button(a, a.sentence, i))}
        </div>
      )}
      {blocked.length > 0 && (
        <ul className="space-y-0.5 text-xs text-secondary">
          {blocked.map((a, i) => (
            <li key={a.action} id={`${id}-why-${i}`}><span className="font-medium">{ACTION_LABEL[a.action]}:</span> {a.sentence}</li>
          ))}
        </ul>
      )}
      <ChannelLink cell={cell} onOpen={handlers.onOpenChannel} target={target} />
    </div>
  )
}

function ChannelLink({ cell, onOpen, target }: { cell: CellDto; onOpen: (target: Target) => void; target: Target }): ReactNode {
  if (!cell.listingId) return null
  return (
    <Button size="sm" color="link-color" className="min-h-6" data-channel-settings={cell.listingId} aria-label={`Channel settings and checks for ${target.label}`} onPress={() => onOpen(target)}>
      Channel settings{cell.overriddenFields.length > 0 ? ` (${cell.overriddenFields.length} overridden)` : ''}
    </Button>
  )
}
