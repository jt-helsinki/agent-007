import { LinkExternal01 } from '@untitledui/icons'
import { useCallback, useState, type ReactNode } from 'react'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { useSaleDetail, useSalesContext } from '@/hooks/use-sales'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { ConfirmDialog } from './confirm-dialog'
import { formatCount, formatDateTime, formatPrice } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import { safeExternalUrl } from '@/lib/sales'
import {
  auditActionLabel, completenessLabel, desiredStateLabel, financeSourceLabel, financeTypeLabel, intentSentence, movementLabel, observedStateLabel, operationStateLabel, operationTypeLabel, removalCodeText,
  UNMATCHED_EXPLANATION, CONFLICT_DISPLAY,
} from '@/lib/sales-messages'
import type { AuditDto, RemovalDto, SaleDetailDto } from '@/server/sales-dto'
import { ErrorState, Notice, Skeleton } from './states'
import { ConflictBadge, Figure, FulfilmentBadge, CancellationBadge, MatchBadge, PaymentBadge, SyncBadge } from './sales-badges'
import { referenceLabel } from './sales-table'
import { SaleAdjustmentForm } from './sale-adjustment-form'
import { SaleRestockPanel } from './sale-restock-panel'
import { SideDrawer } from './side-drawer'
import { ProductStatusBadge } from './status-badge'
import { intentTone } from '@/lib/listing-messages'

function Section({ id, title, children, description }: { id: string; title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <div>
        <h3 id={id} className="text-md font-semibold text-primary">{title}</h3>
        {description && <p className="text-sm text-tertiary">{description}</p>}
      </div>
      {children}
    </section>
  )
}
function Facts({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
      {items.map((i) => (
        <div key={i.label} className="contents">
          <dt className="text-tertiary">{i.label}</dt>
          <dd className="min-w-0 text-primary [overflow-wrap:anywhere]">{i.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** A link from the marketplace data: only http(s) addresses are links, opened in a new tab without referrer or opener. */
function ExternalLink({ url, children }: { url: string | null; children: ReactNode }) {
  const safe = safeExternalUrl(url)
  if (!safe) return null
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-6 items-center gap-1 rounded-sm text-sm font-semibold text-brand-secondary outline-focus-ring hover:underline focus-visible:outline-2 focus-visible:outline-offset-2">
      {children}<span className="sr-only"> (opens in a new tab)</span><LinkExternal01 className="size-4" aria-hidden="true" />
    </a>
  )
}

function removalSentence(r: RemovalDto): string {
  if (r.isSourceListing) return 'The order came from this listing. The marketplace ends it by itself.'
  // The server lists a listing's intents oldest first: the newest decides the sentence.
  const last = r.intents[r.intents.length - 1]
  if (!last) return 'No removal was requested for this listing.'
  return `${operationTypeLabel(last.operationType)}: ${intentSentence(last.status).toLowerCase()}.`
}

function Removals({ detail, gaveUp, polling }: { detail: SaleDetailDto; gaveUp: boolean; polling: boolean }) {
  const { removals, sale } = detail
  if (removals.length === 0) return <p className="text-sm text-secondary">The product has no other listings, so nothing needs to be removed elsewhere.</p>
  return (
    <>
      <p role="status" className="text-sm text-secondary">
        {gaveUp ? 'Still waiting on a marketplace. This page stopped checking automatically; reload the details to check again.' : polling ? 'Waiting for the marketplaces. This page checks again every few seconds.' : sale.syncState === 'attention' ? 'A removal needs your attention below.' : ''}
      </p>
      <ul aria-label="Removal on other marketplaces" className="divide-y divide-secondary rounded-lg border border-secondary">
        {removals.map((r) => (
          <li key={r.listingId} className="space-y-1.5 p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-primary">{r.account.displayName}</span>
              <ExternalLink url={r.externalUrl}>Open the listing</ExternalLink>
            </div>
            <p className="text-secondary">{removalSentence(r)}</p>
            <p className="text-xs text-tertiary">{observedStateLabel(r.observedState)} on the marketplace · {desiredStateLabel(r.desiredState)} · {operationStateLabel(r.operationState)}</p>
            {r.lastError && <p className="text-xs text-secondary">{removalCodeText(r.lastError)}</p>}
            {r.intents.length > 0 && (
              <ul className="space-y-1 text-xs text-secondary">
                {r.intents.map((i) => (
                  <li key={i.intentId} className="flex flex-wrap items-center gap-2">
                    <Badge type="pill-color" size="sm" color={intentTone(i.status)}>{intentSentence(i.status)}</Badge>
                    <span>{operationTypeLabel(i.operationType)}{i.attempts > 1 ? `, ${i.attempts} attempts` : ''}{i.code ? `. ${removalCodeText(i.code)}` : ''}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </>
  )
}

/** The owner's own note in an audit change (a reason or note the owner wrote); everything else in `change` is not shown as text. */
function noteOf(a: AuditDto): string | null {
  const c = a.change
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return null
  for (const key of ['reason', 'note'] as const) {
    const v = (c as Record<string, unknown>)[key]
    if (typeof v === 'string' && v.trim() !== '' && v.length <= 1000) return v
  }
  return null
}
export function AuditList({ items, timeZone }: { items: AuditDto[]; timeZone?: string | null }) {
  if (items.length === 0) return <p className="text-sm text-secondary">Nothing has been recorded for this yet.</p>
  return (
    <ol aria-label="Audit trail, newest first" className="divide-y divide-secondary rounded-lg border border-secondary">
      {items.map((a) => {
        const note = noteOf(a)
        return (
          <li key={a.id} className="space-y-0.5 px-3 py-2 text-sm">
            <p className="font-medium text-primary">{auditActionLabel(a.action)}</p>
            <p className="text-xs text-tertiary">{a.actor.type === 'user' ? 'You' : a.actor.type === 'system' ? 'The system' : 'Another actor'} · <time dateTime={a.occurredAt} title={`${a.occurredAt} (UTC)`}>{formatDateTime(a.occurredAt, undefined, timeZone)}</time></p>
            {note && <p className="text-secondary [overflow-wrap:anywhere]">Note: {note}</p>}
          </li>
        )
      })}
    </ol>
  )
}

function DetailBody({ detail, gaveUp, polling, stale, onRetry, onOpenConflict, onDirty }: {
  detail: SaleDetailDto
  gaveUp: boolean
  polling: boolean
  stale: boolean
  onRetry: () => void
  onOpenConflict: (conflictId: string) => void
  onDirty: (id: string, dirty: boolean) => void
}) {
  const { timeZone } = useSalesContext()
  const { sale, order, line, product, finance, movements } = detail
  const [panel, setPanel] = useState<'adjust' | 'restock' | null>(null)
  const dirtyAdjust = useCallback((d: boolean) => onDirty('adjust', d), [onDirty])
  const dirtyRestock = useCallback((d: boolean) => onDirty('restock', d), [onDirty])
  return (
    <>
      {stale && <Notice tone="warning" role="status" title="Showing older details">The latest refresh failed. <Button size="sm" color="link-color" className="min-h-6" onPress={onRetry}>Retry</Button></Notice>}
      <div className="flex flex-wrap gap-1.5" aria-label="State of this sale" role="group">
        <PaymentBadge state={sale.paymentState} />
        {sale.cancellationState !== 'none' && <CancellationBadge state={sale.cancellationState} />}
        <FulfilmentBadge state={sale.fulfilmentState} />
        <MatchBadge state={sale.match} />
        {sale.conflict.status !== 'none' && <ConflictBadge status={sale.conflict.status} />}
        <SyncBadge state={sale.syncState} />
      </div>
      {sale.match === 'unmatched' && <Notice tone="warning" title="Unmatched sale">{UNMATCHED_EXPLANATION} Nothing was taken from stock and no other listing was removed.</Notice>}
      {sale.conflict.status === 'open' && detail.conflictId && (
        <Notice tone="warning" title={CONFLICT_DISPLAY.open!.label}>
          More units were sold than were in stock. No buyer order was cancelled or refunded.{' '}
          <Button size="sm" color="link-color" className="min-h-6" onPress={() => onOpenConflict(detail.conflictId!)}>Open the conflict</Button>
        </Notice>
      )}
      {(sale.cancellationState === 'cancelled' || sale.paymentState === 'refunded' || sale.paymentState === 'partially_refunded') && (
        <Notice title="Cancelled or refunded: finance only">A cancellation or refund is recorded as a finance event. It did not put units back in stock and it did not publish the product again. Restocking is a separate step below.</Notice>
      )}

      <Section id="sale-order" title="Order">
        <Facts items={[
          { label: 'Order reference', value: referenceLabel(sale) },
          { label: 'Channel and account', value: `${sale.account.displayName}${sale.manual ? ' (no marketplace)' : ''}` },
          { label: 'Ordered', value: <time dateTime={sale.orderedAt}>{formatDateTime(sale.orderedAt, undefined, timeZone)}</time> },
          ...(order.paidAt ? [{ label: 'Paid', value: <time dateTime={order.paidAt}>{formatDateTime(order.paidAt, undefined, timeZone)}</time> }] : []),
          { label: 'Order total', value: formatPrice(order.total) },
          ...(order.buyerRef ? [{ label: 'Buyer reference', value: <span className="tabular-nums">{order.buyerRef}</span> }] : []),
        ]} />
      </Section>

      <Section id="sale-line" title="Line item">
        <Facts items={[
          { label: 'SKU', value: sale.sku ?? 'No SKU' },
          ...(sale.title ? [{ label: 'Title', value: sale.title }] : []),
          ...(line.externalSku ? [{ label: 'Marketplace SKU', value: line.externalSku }] : []),
          { label: 'Units', value: formatCount(sale.units) },
          { label: 'Unit price', value: formatPrice(sale.unitPrice) },
          { label: 'Gross item amount', value: formatPrice(sale.gross) },
          ...(line.category ? [{ label: 'Category', value: line.category }] : []),
          ...(line.cost ? [{ label: 'Cost when sold', value: formatPrice(line.cost) }] : []),
        ]} />
        {product && (
          <div className="space-y-2 rounded-lg border border-secondary p-3 text-sm">
            <p className="font-medium text-primary">Product {product.sku} <ProductStatusBadge status={product.status} />{product.archived ? <span className="ml-2 text-tertiary">Archived</span> : null}</p>
            <p className="text-secondary">{product.onHand} on hand, {product.reserved} reserved.</p>
            <div className="flex flex-wrap gap-3">
              <Button size="sm" color="secondary" href={`/products/${product.id}`}>Open the product</Button>
              <Button size="sm" color="secondary" href={`/products/${product.id}?tab=listings`}>Open its listings</Button>
            </div>
          </div>
        )}
        <ExternalLink url={detail.listing?.externalUrl ?? null}>Open the matched listing on the marketplace</ExternalLink>
      </Section>

      <Section id="sale-money" title="Money" description="Every amount is in its own currency. Nothing is added across currencies, and a figure that is not recorded reads Unknown, never 0.">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
          {([['Gross', null], ['Fees', sale.fees], ['Refunds', sale.refunds], ['Shipping', sale.shipping], ['Corrections', sale.adjustments], ['Net', sale.net]] as const).map(([label, fig]) => (
            <div key={label}><dt className="text-xs text-tertiary">{label}</dt><dd>{fig ? <Figure figure={fig} /> : <span className="tabular-nums">{formatPrice(sale.gross)}</span>}</dd></div>
          ))}
        </dl>
        {sale.hasOrderLevelFinance && <Notice title="Some entries belong to the whole order">They cannot be split per line, so they are marked "Whole order" in the timeline and are not counted in this line's figures.</Notice>}
        <h4 className="text-sm font-semibold text-primary">Finance timeline</h4>
        {finance.length === 0 ? <p className="text-sm text-secondary">No finance entries are recorded for this sale yet.</p> : (
          <ol aria-label="Finance entries" className="divide-y divide-secondary rounded-lg border border-secondary">
            {finance.map((f) => (
              <li key={f.id} className="space-y-0.5 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-medium text-primary">{financeTypeLabel(f.entryType)}{f.scope === 'order' ? ' (whole order)' : ''}</span>
                  <span className="font-medium tabular-nums text-primary">{formatPrice(f.amount)}</span>
                </div>
                <p className="text-xs text-tertiary"><time dateTime={f.effectiveAt} title={`${f.effectiveAt} (UTC)`}>{formatDateTime(f.effectiveAt, undefined, timeZone)}</time> · {financeSourceLabel(f.source)} · {completenessLabel(f.completeness)}</p>
                {f.reason && <p className="text-secondary [overflow-wrap:anywhere]">Reason: {f.reason}</p>}
              </li>
            ))}
          </ol>
        )}
        <div>
          <Button size="sm" color="secondary" aria-expanded={panel === 'adjust'} onPress={() => setPanel(panel === 'adjust' ? null : 'adjust')}>{panel === 'adjust' ? 'Hide the correction form' : 'Record a correction'}</Button>
        </div>
        {panel === 'adjust' && <SaleAdjustmentForm detail={detail} onDirty={dirtyAdjust} />}
      </Section>

      <Section id="sale-stock" title="Stock" description="Units taken when the order was stored and any put back since.">
        {movements.length === 0 ? <p className="text-sm text-secondary">{sale.match === 'unmatched' ? 'No stock was taken because no listing matched.' : 'No stock movement is recorded for this line.'}</p> : (
          <ol aria-label="Stock movements" className="divide-y divide-secondary rounded-lg border border-secondary">
            {movements.map((m) => (
              <li key={m.id} className="space-y-0.5 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-medium text-primary">{movementLabel(m.reason)}</span>
                  <span className="tabular-nums text-primary">{m.onHandDelta > 0 ? '+' : ''}{m.onHandDelta} on hand</span>
                </div>
                <p className="text-xs text-tertiary"><time dateTime={m.createdAt} title={`${m.createdAt} (UTC)`}>{formatDateTime(m.createdAt, undefined, timeZone)}</time>{m.reservedDelta !== 0 ? ` · ${m.reservedDelta > 0 ? '+' : ''}${m.reservedDelta} reserved` : ''}</p>
                {m.note && <p className="text-secondary [overflow-wrap:anywhere]">Note: {m.note}</p>}
              </li>
            ))}
          </ol>
        )}
        <div>
          <Button size="sm" color="secondary" aria-expanded={panel === 'restock'} onPress={() => setPanel(panel === 'restock' ? null : 'restock')}>{panel === 'restock' ? 'Hide the restock form' : 'Put units back in stock'}</Button>
        </div>
        {panel === 'restock' && <SaleRestockPanel detail={detail} onDirty={dirtyRestock} />}
      </Section>

      <Section id="sale-removal" title="Removal on other marketplaces" description="When a product sells out, its other listings are ended so it is not sold twice.">
        <Removals detail={detail} gaveUp={gaveUp} polling={polling} />
      </Section>

      <Section id="sale-audit" title="History"><AuditList items={detail.audit} timeZone={timeZone} /></Section>
    </>
  )
}

/**
 * One sale in a side drawer (modal: focus trapped, Escape closes, focus returns to the row's reference button or, when that is gone, to the results heading).
 * Closing with unsaved input in a form asks first. While a removal elsewhere is in flight the detail is read again at a bounded interval.
 */
export function SaleDetailDrawer({ orderLineId, label, onClose, onOpenConflict }: { orderLineId: string; label: string; onClose: () => void; onOpenConflict: (conflictId: string) => void }) {
  const q = useSaleDetail(orderLineId)
  const [dirtyIds, setDirtyIds] = useState<ReadonlySet<string>>(new Set())
  const [confirmClose, setConfirmClose] = useState(false)
  const setDirty = useCallback((id: string, dirty: boolean) => setDirtyIds((s) => { if (s.has(id) === dirty) return s; const n = new Set(s); if (dirty) n.add(id); else n.delete(id); return n }), [])
  const dirty = dirtyIds.size > 0
  const { dialog: guard } = useUnsavedGuard(dirty, { title: 'Leave without saving?', body: <p>You have unsaved input in this sale. It is lost if you leave this page or sign out.</p> })
  const tryClose = () => { if (dirty) setConfirmClose(true); else onClose() }
  const polling = q.data ? q.data.sale.syncState === 'in_progress' || q.data.removals.some((r) => r.intents.some((i) => ['pending', 'in_progress', 'uncertain'].includes(i.status))) : false

  return (
    <>
      <SideDrawer label={`Sale ${label}`} title={`Sale ${label}`} subtitle={q.data ? `${q.data.sale.account.displayName}` : undefined} onRequestClose={tryClose}>
        {q.status === 'loading' ? (
          <div role="status" aria-label="Loading the sale" className="space-y-4"><Skeleton className="h-6 w-2/3" /><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div>
        ) : q.status === 'error' || !q.data ? (
          <ErrorState title="Could not load this sale" message={publicMessage(q.error)} actions={<><Button size="sm" color="secondary" onPress={() => void q.refetch()}>Try again</Button><Button size="sm" color="secondary" onPress={onClose}>Close</Button></>} />
        ) : (
          <DetailBody detail={q.data} gaveUp={q.gaveUp} polling={polling && !q.gaveUp} stale={q.stale} onRetry={() => void q.refetch()} onOpenConflict={onOpenConflict} onDirty={setDirty} />
        )}
      </SideDrawer>
      <ConfirmDialog isOpen={confirmClose} onOpenChange={setConfirmClose} title="Discard what you typed?" confirmLabel="Discard and close" destructive onConfirm={() => { setConfirmClose(false); onClose() }}>
        <p>This sale has input you have not saved (a correction or a restock). Closing it discards that input.</p>
      </ConfirmDialog>
      {guard}
    </>
  )
}
