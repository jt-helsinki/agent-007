import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Button } from '@/components/base/buttons/button'
import { RadioButton, RadioGroup } from '@/components/base/radio-buttons/radio-buttons'
import { TextArea } from '@/components/base/textarea/textarea'
import { conflictKey, invalidateAfterSalesWrite, useConflict, useSalesContext } from '@/hooks/use-sales'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { formatDateTime } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import { CONFLICT_RESOLUTION_KINDS, noteError, salesPublicMessage } from '@/lib/sales'
import { RESOLUTION_KIND_LABEL, resolutionKindLabel, salesErrorText } from '@/lib/sales-messages'
import type { ConflictDetailDto } from '@/server/sales-dto'
import { ConfirmDialog } from './confirm-dialog'
import { ConflictBadge } from './sales-badges'
import { AuditList } from './sale-detail-drawer'
import { SideDrawer } from './side-drawer'
import { ProductStatusBadge } from './status-badge'
import { ErrorState, Notice, Skeleton } from './states'

export const NO_AUTOMATIC_ACTION = 'No buyer order is cancelled or refunded automatically. Resolving a conflict only records what you decided and did outside this app.'

type Outcome =
  | { kind: 'closed'; closedAs: 'resolved' | 'dismissed'; replayed: boolean }
  | { kind: 'already_resolved' }
  | { kind: 'version_conflict' }

function ResolveForm({ detail, onDirty, onOutcome }: { detail: ConflictDetailDto; onDirty: (dirty: boolean) => void; onOutcome: (o: Outcome) => void }) {
  const { api, queryClient } = useSalesContext()
  const [kind, setKind] = useState<string>('')
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<{ kind?: string; note?: string; form?: string }>({})
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const formRef = useRef<HTMLFormElement>(null)
  const dirty = kind !== '' || note.trim() !== ''
  useEffect(() => { onDirty(dirty); return () => onDirty(false) }, [dirty, onDirty])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (sending.current) return
    const next = { kind: kind === '' ? 'Choose how it was settled.' : undefined, note: noteError(note, 'note') }
    setErrors(next)
    if (next.kind || next.note) { requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [role="radio"]')?.focus()); return }
    sending.current = true
    setBusy(true)
    try {
      const answer = await api.resolveConflict({ conflictId: detail.conflict.id, expectedVersion: detail.conflict.version, kind: kind as never, note: note.trim() })
      // Always show what the server says now (no optimistic state), then read the lists again.
      queryClient.setQueryData(conflictKey(detail.conflict.id), answer.ok ? answer.detail : answer.latest)
      void invalidateAfterSalesWrite(queryClient)
      if (answer.ok) {
        onOutcome({ kind: 'closed', closedAs: answer.closedAs, replayed: answer.replayed })
      } else {
        onOutcome({ kind: answer.code })
        setErrors({ form: salesErrorText(answer.code) })
      }
    } catch (error) {
      setErrors({ form: salesPublicMessage(error) })
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return (
    <form ref={formRef} noValidate onSubmit={submit} aria-label="Resolve this conflict" className="space-y-4">
      <Notice title="This records your decision only">{NO_AUTOMATIC_ACTION} Stock, orders and finance entries are not changed by this form.</Notice>
      <RadioGroup aria-label="How was it settled?" value={kind} onChange={(v) => !busy && setKind(v)} isReadOnly={busy} isInvalid={Boolean(errors.kind)} className="gap-3">
        {CONFLICT_RESOLUTION_KINDS.map((k) => <RadioButton key={k} value={k} label={RESOLUTION_KIND_LABEL[k]!.label} hint={RESOLUTION_KIND_LABEL[k]!.help} />)}
      </RadioGroup>
      {errors.kind && <p role="alert" className="text-sm text-error-primary">{errors.kind}</p>}
      <TextArea label="Note" name="note" rows={3} value={note} onChange={(v) => !busy && setNote(v)} isReadOnly={busy} isRequired isInvalid={Boolean(errors.note)} hint={errors.note ?? 'What you did, for example "Shipped the first order on 3 March, refunded the second by message". Kept in the history.'} validationBehavior="aria" />
      {errors.form && <p role="alert" className="text-sm text-error-primary">{errors.form}</p>}
      <Button type="submit" size="md" isLoading={busy} showTextWhileLoading>Record my decision</Button>
    </form>
  )
}

function OrderCard({ title, children }: { title: string; children: ReactNode }) {
  return <div className="space-y-1 rounded-lg border border-secondary p-3 text-sm"><h4 className="font-semibold text-primary">{title}</h4>{children}</div>
}

function Body({ detail, stale, onRetry, onOpenSale, onDirty }: { detail: ConflictDetailDto; stale: boolean; onRetry: () => void; onOpenSale: (orderLineId: string, label: string) => void; onDirty: (dirty: boolean) => void }) {
  const { timeZone } = useSalesContext()
  const { conflict: c, product } = detail
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const outcomeHeading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { if (outcome) outcomeHeading.current?.focus() }, [outcome])
  const open = c.status === 'open'
  return (
    <>
      {stale && <Notice tone="warning" role="status" title="Showing older details">The latest refresh failed. <Button size="sm" color="link-color" className="min-h-6" onPress={onRetry}>Retry</Button></Notice>}
      {outcome && (
        <div role="status" className="space-y-1 rounded-lg border border-secondary bg-secondary p-3 text-sm">
          <h3 ref={outcomeHeading} tabIndex={-1} className="font-semibold text-primary outline-hidden">
            {outcome.kind === 'closed' ? (outcome.replayed ? 'Already recorded' : outcome.closedAs === 'dismissed' ? 'Conflict dismissed' : 'Conflict resolved') : outcome.kind === 'already_resolved' ? 'Already closed' : 'This conflict changed'}
          </h3>
          <p className="text-secondary">
            {outcome.kind === 'closed' ? `Your decision is recorded. ${NO_AUTOMATIC_ACTION}` : outcome.kind === 'already_resolved' ? `${salesErrorText('already_resolved')} The latest state is below.` : `${salesErrorText('version_conflict')} What you typed is kept.`}
          </p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2"><ConflictBadge status={c.status} /><span className="text-sm text-tertiary">Version {c.version}</span></div>
      <p className="text-sm text-secondary">
        More units were sold than were in stock when this order arrived. The units that were in stock are allocated; the rest could not be. The app never stops or cancels a buyer order by itself.
      </p>

      <section aria-labelledby="conflict-orders" className="space-y-3">
        <h3 id="conflict-orders" className="text-md font-semibold text-primary">The two orders</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <OrderCard title="Earlier orders that took the units">
            {detail.competingSales.length === 0 ? <p className="text-secondary">No earlier sale is recorded for these units.</p> : (
              <ul className="space-y-2">
                {detail.competingSales.map((s) => (
                  <li key={s.orderLineId} className="space-y-0.5">
                    <Button size="sm" color="link-color" className="min-h-6" onPress={() => onOpenSale(s.orderLineId, s.orderReference)}>{s.orderReference}</Button>
                    <p className="text-xs text-tertiary">{s.account.displayName} · {s.units} {s.units === 1 ? 'unit' : 'units'} · <time dateTime={s.committedAt}>{formatDateTime(s.committedAt, undefined, timeZone)}</time></p>
                  </li>
                ))}
              </ul>
            )}
          </OrderCard>
          <OrderCard title="This order, which came after">
            <Button size="sm" color="link-color" className="min-h-6" onPress={() => onOpenSale(c.orderLineId, c.orderReference)}>{c.orderReference}</Button>
            <p className="text-xs text-tertiary">{c.account.displayName} · <time dateTime={c.orderedAt}>{formatDateTime(c.orderedAt, undefined, timeZone)}</time></p>
            <dl className="grid grid-cols-[max-content_1fr] gap-x-3 text-sm">
              <dt className="text-tertiary">Ordered</dt><dd className="tabular-nums">{c.requestedQuantity}</dd>
              <dt className="text-tertiary">In stock</dt><dd className="tabular-nums">{c.allocatedQuantity}</dd>
              <dt className="text-tertiary">Short</dt><dd className="font-medium tabular-nums text-primary">{c.unfulfilledQuantity}</dd>
            </dl>
          </OrderCard>
        </div>
      </section>

      <section aria-labelledby="conflict-stock" className="space-y-2">
        <h3 id="conflict-stock" className="text-md font-semibold text-primary">Stock now</h3>
        {product ? (
          <p className="text-sm text-secondary">{product.sku} <ProductStatusBadge status={product.status} /> {product.onHand} on hand, {product.reserved} reserved, {product.available} available.</p>
        ) : <p className="text-sm text-secondary">The order matched no local product, so there is no stock to show.</p>}
        {product && <Button size="sm" color="secondary" href={`/products/${product.id}`}>Open the product</Button>}
      </section>

      {!open && (
        <section aria-labelledby="conflict-resolution" className="space-y-2">
          <h3 id="conflict-resolution" className="text-md font-semibold text-primary">How it was closed</h3>
          <p className="text-sm text-secondary">{resolutionKindLabel(detail.resolutionKind)}{c.resolvedAt ? <> on <time dateTime={c.resolvedAt}>{formatDateTime(c.resolvedAt, undefined, timeZone)}</time></> : null}.</p>
          {c.resolutionNote && <p className="text-sm text-secondary [overflow-wrap:anywhere]">Note: {c.resolutionNote}</p>}
          <p className="text-xs text-tertiary">{NO_AUTOMATIC_ACTION}</p>
        </section>
      )}

      {detail.actions.canResolve && (
        <section aria-labelledby="conflict-resolve" className="space-y-3">
          <h3 id="conflict-resolve" className="text-md font-semibold text-primary">Resolve</h3>
          <ResolveForm detail={detail} onDirty={onDirty} onOutcome={setOutcome} />
        </section>
      )}

      <section aria-labelledby="conflict-history" className="space-y-2"><h3 id="conflict-history" className="text-md font-semibold text-primary">History</h3><AuditList items={detail.audit} timeZone={timeZone} /></section>
    </>
  )
}

/** One conflict in a side drawer: both orders, the stock now, the resolution form, and what the latest version says when it changed under the owner. */
export function ConflictDrawer({ conflictId, label, onClose, onOpenSale }: { conflictId: string; label: string; onClose: () => void; onOpenSale: (orderLineId: string, label: string) => void }) {
  const q = useConflict(conflictId)
  const [dirty, setDirty] = useState(false)
  const setDirtyStable = useCallback((d: boolean) => setDirty(d), [])
  const [confirmClose, setConfirmClose] = useState(false)
  const { dialog: guard } = useUnsavedGuard(dirty, { title: 'Leave without recording your decision?', body: <p>You have started resolving this conflict. Leaving discards what you typed.</p> })
  const tryClose = () => { if (dirty) setConfirmClose(true); else onClose() }
  return (
    <>
      <SideDrawer label={`Conflict ${label}`} title={`Conflict ${label}`} subtitle={q.data ? q.data.conflict.account.displayName : undefined} onRequestClose={tryClose}>
        {q.status === 'loading' ? (
          <div role="status" aria-label="Loading the conflict" className="space-y-4"><Skeleton className="h-6 w-2/3" /><Skeleton className="h-24 w-full" /></div>
        ) : q.status === 'error' || !q.data ? (
          <ErrorState title="Could not load this conflict" message={publicMessage(q.error)} actions={<><Button size="sm" color="secondary" onPress={() => void q.refetch()}>Try again</Button><Button size="sm" color="secondary" onPress={onClose}>Close</Button></>} />
        ) : (
          <Body detail={q.data} stale={q.stale} onRetry={() => void q.refetch()} onOpenSale={onOpenSale} onDirty={setDirtyStable} />
        )}
      </SideDrawer>
      <ConfirmDialog isOpen={confirmClose} onOpenChange={setConfirmClose} title="Discard what you typed?" confirmLabel="Discard and close" destructive onConfirm={() => { setConfirmClose(false); onClose() }}>
        <p>You have started resolving this conflict. Closing discards what you typed.</p>
      </ConfirmDialog>
      {guard}
    </>
  )
}
