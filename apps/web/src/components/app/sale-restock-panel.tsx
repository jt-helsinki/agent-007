import { useEffect, useRef, useState } from 'react'
import { RESTOCK_REASONS } from '@marketplace/domain'
import { Button } from '@/components/base/buttons/button'
import { Checkbox } from '@/components/base/checkbox/checkbox'
import { Input } from '@/components/base/input/input'
import { TextArea } from '@/components/base/textarea/textarea'
import { invalidateAfterSalesWrite, useSalesContext } from '@/hooks/use-sales'
import { newIdempotencyKey, noteError, parseUnits, salesErrorCodeOf, salesPublicMessage } from '@/lib/sales'
import { heldBackText, restockReasonLabel, salesErrorText } from '@/lib/sales-messages'
import type { ConfirmRestockResultDto, RestockPreviewDto, SaleDetailDto } from '@/server/sales-dto'
import { productStatusLabel } from './status-badge'
import { SelectField } from './form-fields'
import { Notice } from './states'

type Phase = { kind: 'edit' } | { kind: 'previewing' } | { kind: 'preview'; preview: RestockPreviewDto } | { kind: 'recording'; preview: RestockPreviewDto }

export const RESTOCK_NOT_REPUBLISH = 'Putting units back in stock does not publish the product again on any marketplace. To sell it again, prepare and approve its listings as usual: that is always a new approval.'

/**
 * Restock, kept apart from refunds and cancellations: a cancelled or refunded order never puts units back by itself. The owner chooses a quantity (bounded by
 * sold minus restocked), gives a reason, looks at the preview, ticks an approval that names the effect, and only then confirms. After a restock there is never a
 * one-click publish: the panel links to the product's listings instead.
 */
export function SaleRestockPanel({ detail, onDirty }: { detail: SaleDetailDto; onDirty: (dirty: boolean) => void }) {
  const { api, queryClient } = useSalesContext()
  const { sale, product, restock } = detail
  const max = restock.restockable
  const [quantity, setQuantity] = useState(String(Math.max(1, max)))
  const [reason, setReason] = useState<(typeof RESTOCK_REASONS)[number]>('cancellation')
  const [note, setNote] = useState('')
  const [approved, setApproved] = useState(false)
  const [phase, setPhase] = useState<Phase>({ kind: 'edit' })
  const [errors, setErrors] = useState<{ quantity?: string; note?: string; form?: string }>({})
  const [mismatch, setMismatch] = useState(false)
  const [result, setResult] = useState<Extract<ConfirmRestockResultDto, { ok: true }> | null>(null)
  const key = useRef(newIdempotencyKey())
  const sending = useRef(false)
  const resultHeading = useRef<HTMLHeadingElement>(null)
  const previewHeading = useRef<HTMLHeadingElement>(null)
  const busy = phase.kind === 'previewing' || phase.kind === 'recording'

  const dirty = (note.trim() !== '' || phase.kind === 'preview') && result === null
  useEffect(() => { onDirty(dirty); return () => onDirty(false) }, [dirty, onDirty])
  useEffect(() => { if (result) resultHeading.current?.focus() }, [result])
  useEffect(() => { if (phase.kind === 'preview') previewHeading.current?.focus() }, [phase.kind])

  const changeQuantity = (v: string) => {
    if (busy) return
    setQuantity(v)
    // A different quantity is a different request: the preview and the approval no longer apply.
    if (phase.kind === 'preview') { setPhase({ kind: 'edit' }); setApproved(false) }
  }

  async function check() {
    if (sending.current || busy) return
    const units = parseUnits(quantity, Math.max(1, max))
    const next = { quantity: units === null ? `Enter a whole number of units from 1 to ${max}.` : undefined, note: noteError(note, 'reason note') }
    setErrors(next)
    if (units === null || next.note) return
    sending.current = true
    setPhase({ kind: 'previewing' })
    setResult(null)
    try {
      const preview = await api.previewRestock({ orderLineId: sale.orderLineId, quantity: units })
      setApproved(false)
      setPhase({ kind: 'preview', preview })
    } catch (error) {
      setErrors({ form: salesPublicMessage(error) })
      setPhase({ kind: 'edit' })
    } finally {
      sending.current = false
    }
  }

  async function confirm() {
    if (sending.current || phase.kind !== 'preview' || !phase.preview.allowed || !approved) return
    const preview = phase.preview
    const units = parseUnits(quantity, Math.max(1, max))
    if (units === null) return
    sending.current = true
    setPhase({ kind: 'recording', preview })
    setMismatch(false)
    try {
      const answer = await api.confirmRestock({ orderLineId: sale.orderLineId, reason, quantity: units, restockApproved: true, note: note.trim(), idempotencyKey: key.current })
      void invalidateAfterSalesWrite(queryClient)
      if (answer.ok) {
        setResult(answer)
        setNote('')
        setApproved(false)
        setErrors({})
        setPhase({ kind: 'edit' })
        key.current = newIdempotencyKey()
      } else {
        setErrors({ form: salesErrorText(answer.code) ?? 'The units could not be put back.' })
        setPhase({ kind: 'edit' })
      }
    } catch (error) {
      setErrors({ form: salesPublicMessage(error) })
      if (salesErrorCodeOf(error) === 'idempotency_mismatch') setMismatch(true)
      setPhase({ kind: 'preview', preview })
    } finally {
      sending.current = false
    }
  }

  const listingsHref = product ? `/products/${product.id}?tab=listings` : null
  const preview = phase.kind === 'preview' || phase.kind === 'recording' ? phase.preview : null
  const units = parseUnits(quantity, Math.max(1, max))

  return (
    <div className="space-y-4">
      <Notice tone="warning" title="A cancellation or refund does not put units back">
        A cancelled or refunded order is a finance event. It does not restock and it does not publish the product again. Putting units back is a separate step that you choose here.
      </Notice>

      {result && (
        <div role="status" className="space-y-2 rounded-lg border border-secondary bg-secondary p-3 text-sm">
          <h4 ref={resultHeading} tabIndex={-1} className="font-semibold text-primary outline-hidden">{result.replayed ? 'Already put back' : 'Units put back in stock'}</h4>
          <p className="text-secondary">
            Stock is now {result.product.onHand} on hand, {result.product.available} available. The product is {productStatusLabel(result.product.status)}.
            {result.statusChanged ? ' Its status changed because stock is back.' : ''}
          </p>
          {result.statusHeldBack && <p className="text-secondary">{heldBackText(result.statusHeldBack)}</p>}
          <p className="font-medium text-primary">{RESTOCK_NOT_REPUBLISH}</p>
          {listingsHref && <Button size="sm" color="secondary" href={listingsHref}>Go to the product&apos;s listings</Button>}
        </div>
      )}

      {max === 0 || sale.productId === null ? (
        <p className="text-sm text-secondary">
          {sale.productId === null ? 'This sale matched no local listing, so no stock was taken and there is nothing to put back.' : 'Every sold unit of this sale is already back in stock. Nothing is left to restock.'}
        </p>
      ) : (
        <form noValidate aria-label="Put units back in stock" onSubmit={(e) => { e.preventDefault(); void check() }} className="space-y-4">
          <p className="text-sm text-secondary">{restock.sold} sold, {restock.restocked} already put back. You can put back at most {max}.</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input label="Units to put back" name="quantity" inputMode="numeric" autoComplete="off" value={quantity} onChange={changeQuantity} isReadOnly={busy} isRequired isInvalid={Boolean(errors.quantity)} hint={errors.quantity ?? `1 to ${max}`} validationBehavior="aria" />
            <SelectField label="Why" value={reason} onChange={(e) => !busy && setReason(e.target.value as typeof reason)} aria-readonly={busy || undefined} options={RESTOCK_REASONS.map((r) => ({ value: r, label: restockReasonLabel(r) }))} />
          </div>
          <TextArea label="Note" name="note" rows={2} value={note} onChange={(v) => !busy && setNote(v)} isReadOnly={busy} isRequired isInvalid={Boolean(errors.note)} hint={errors.note ?? 'What happened to the units, for example "Returned unopened, checked on the shelf". Kept in the history.'} validationBehavior="aria" />
          {errors.form && <p role="alert" className="text-sm text-error-primary">{errors.form}</p>}

          {phase.kind === 'previewing' && <p role="status" className="text-sm text-secondary">Checking what would happen…</p>}
          {preview && (
            <div className="space-y-3 rounded-lg border border-secondary p-3 text-sm" aria-label="What putting the units back would do" role="group">
              <h4 ref={previewHeading} tabIndex={-1} className="font-semibold text-primary outline-hidden">What would happen</h4>
              {!preview.allowed ? (
                <p role="alert" className="text-error-primary">{salesErrorText(preview.refusal) ?? 'This restock is not possible.'} At most {preview.maxQuantity} can be put back.</p>
              ) : (
                <ul className="list-disc space-y-1 pl-5 text-secondary">
                  <li>Stock of {preview.product.sku} goes from {preview.product.onHand} to {preview.onHandAfter} on hand.</li>
                  <li>
                    {preview.statusAfter !== preview.product.status
                      ? `The product status changes from ${productStatusLabel(preview.product.status)} to ${productStatusLabel(preview.statusAfter)}.`
                      : `The product stays ${productStatusLabel(preview.product.status)}.`}
                    {preview.statusHeldBack ? ` ${heldBackText(preview.statusHeldBack)}` : ''}
                  </li>
                  {preview.liveListings > 0 && <li>{preview.liveListings} {preview.liveListings === 1 ? 'listing is' : 'listings are'} still live or pending on a marketplace. Nothing about them changes.</li>}
                  <li>Nothing is published. {preview.republishRequiresApproval ? 'Selling it again needs a new approval of its listings.' : ''}</li>
                </ul>
              )}
              {preview.allowed && (
                <Checkbox
                  isSelected={approved}
                  onChange={(v) => !busy && setApproved(v)}
                  label={`Yes, put ${units ?? 'these'} ${units === 1 ? 'unit' : 'units'} of ${preview.product.sku} back in stock. Do not publish it.`}
                  hint="Restocking is recorded in the stock history and cannot be edited afterwards."
                />
              )}
            </div>
          )}
          {mismatch && <Button size="sm" color="secondary" onPress={() => { key.current = newIdempotencyKey(); setMismatch(false); setErrors({}) }}>Start a new form</Button>}
          <div className="flex flex-wrap gap-3">
            {phase.kind !== 'preview' && phase.kind !== 'recording' && <Button type="submit" size="md" color="secondary" isLoading={phase.kind === 'previewing'} showTextWhileLoading>Check what would happen</Button>}
            {preview?.allowed && (
              <Button size="md" color="primary" isDisabled={!approved} isLoading={phase.kind === 'recording'} showTextWhileLoading onPress={() => void confirm()} aria-describedby={approved ? undefined : 'restock-approve-help'}>
                {`Put ${units ?? ''} ${units === 1 ? 'unit' : 'units'} back in stock`}
              </Button>
            )}
          </div>
          {preview?.allowed && !approved && <p id="restock-approve-help" className="text-xs text-tertiary">Tick the box above to confirm.</p>}
        </form>
      )}
    </div>
  )
}
