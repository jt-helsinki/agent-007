import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react'
import { Heading } from 'react-aria-components'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { TextArea } from '@/components/base/textarea/textarea'
import { Dialog, Modal, ModalOverlay } from '@/components/application/modals/modal'
import { invalidateAfterSalesWrite, useSalesContext } from '@/hooks/use-sales'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { formatPrice } from '@/lib/format'
import { CURRENCY_CODES } from '@/lib/product-form'
import { localDateTimeNow, localDateTimeToIso, newIdempotencyKey, noteError, parseAmount, parseUnits, salesErrorCodeOf, salesPublicMessage } from '@/lib/sales'
import { SALE_SOURCE_LABEL, delistDecisionText, delistDecisionTone, removalCodeText, stockOutcomeText } from '@/lib/sales-messages'
import type { ManualSalePreviewDto, RecordManualSaleResultDto } from '@/server/sales-dto'
import { Badge } from '@/components/base/badges/badges'
import { ConfirmDialog } from './confirm-dialog'
import { SelectField } from './form-fields'
import { Notice } from './states'
import { productStatusLabel } from './status-badge'

type Fields = { sku: string; quantity: string; amount: string; currency: string; soldAt: string; source: string; reason: string }
type Errors = Partial<Record<keyof Fields | 'form', string>>
type Phase = { kind: 'edit' } | { kind: 'previewing' } | { kind: 'preview'; preview: ManualSalePreviewDto } | { kind: 'recording'; preview: ManualSalePreviewDto } | { kind: 'done'; result: RecordManualSaleResultDto }

const emptyFields = (): Fields => ({ sku: '', quantity: '1', amount: '', currency: '', soldAt: localDateTimeNow(), source: 'in_person', reason: '' })
const SOURCES = Object.keys(SALE_SOURCE_LABEL)

/**
 * Record a sale made outside any connected marketplace. FORM -> PREVIEW (the stock effect and which other listings would be withdrawn, from the server's own
 * planner) -> explicit CONFIRM -> RESULT. One idempotency key per form instance: a double click or a retry after a network error sends the same key, so the
 * sale is recorded once; the key is replaced only after a successful record or when the owner deliberately starts a new form.
 */
export function ManualSaleDialog({ onClose, onOpenConflict, onOpenSale }: { onClose: () => void; onOpenConflict: (conflictId: string) => void; onOpenSale: (orderLineId: string, label: string) => void }) {
  const { api, queryClient } = useSalesContext()
  const [fields, setFields] = useState<Fields>(emptyFields)
  const [errors, setErrors] = useState<Errors>({})
  const [phase, setPhase] = useState<Phase>({ kind: 'edit' })
  // `attempted`: a record request was sent with the current key, so the request content is fixed until the owner starts a new form.
  const [attempted, setAttempted] = useState(false)
  const [mismatch, setMismatch] = useState(false)
  const key = useRef(newIdempotencyKey())
  const sending = useRef(false)
  const formRef = useRef<HTMLFormElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const [confirmClose, setConfirmClose] = useState(false)

  const initial = useRef(fields)
  const dirty = phase.kind !== 'done' && (fields.sku.trim() !== '' || fields.amount.trim() !== '' || fields.reason.trim() !== '' || fields.quantity !== initial.current.quantity || fields.currency !== '')
  const { dialog: guard } = useUnsavedGuard(dirty, { title: 'Leave without recording the sale?', body: <p>You started a manual sale. Leaving discards what you typed.</p> })
  const busy = phase.kind === 'previewing' || phase.kind === 'recording'
  const locked = busy || attempted

  useEffect(() => { if (phase.kind === 'preview' || phase.kind === 'done') heading.current?.focus() }, [phase.kind])

  const set = (name: keyof Fields) => (value: string) => { if (!locked && phase.kind === 'edit') setFields((f) => ({ ...f, [name]: value })) }

  function build(): { input: Parameters<typeof api.previewManualSale>[0] } | { errors: Errors } {
    const next: Errors = {}
    const quantity = parseUnits(fields.quantity, 100_000)
    if (quantity === null) next.quantity = 'Enter a whole number of units from 1 to 100,000.'
    if (fields.sku.trim() === '') next.sku = 'Enter the SKU of the product that was sold.'
    if (fields.currency === '') next.currency = 'Choose a currency.'
    const price = fields.currency === '' ? ({ ok: false, error: fields.amount.trim() === '' ? 'Enter an amount.' : 'Choose the currency first.' } as const) : parseAmount(fields.amount, fields.currency)
    if (!price.ok) next.amount = price.error
    const soldAt = localDateTimeToIso(fields.soldAt)
    if (soldAt === null) next.soldAt = 'Enter the date and time of the sale.'
    else if (Date.parse(soldAt) > Date.now() + 86_400_000) next.soldAt = 'The sale cannot be in the future.'
    const reason = noteError(fields.reason, 'note')
    if (reason) next.reason = reason
    if (Object.keys(next).length > 0 || !price.ok || quantity === null || soldAt === null) return { errors: next }
    return { input: { sku: fields.sku.trim(), quantity, unitPrice: price.money, soldAt, source: fields.source as never, reason: fields.reason.trim() } }
  }
  const focusInvalid = () => requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())

  function placeError(error: unknown): Errors {
    const code = salesErrorCodeOf(error)
    const text = salesPublicMessage(error)
    if (code === 'not_found' || code === 'product_archived') return { sku: code === 'not_found' ? 'No product has that SKU.' : text }
    if (code === 'currency_mismatch') return { amount: text }
    return { form: text }
  }

  async function check(event?: FormEvent) {
    event?.preventDefault()
    if (sending.current || phase.kind !== 'edit') return
    const built = build()
    if ('errors' in built) { setErrors(built.errors); focusInvalid(); return }
    setErrors({})
    sending.current = true
    setPhase({ kind: 'previewing' })
    try {
      const preview = await api.previewManualSale(built.input)
      setPhase({ kind: 'preview', preview })
    } catch (error) {
      setErrors(placeError(error))
      setPhase({ kind: 'edit' })
      focusInvalid()
    } finally {
      sending.current = false
    }
  }

  async function record() {
    if (sending.current || phase.kind !== 'preview') return
    const built = build()
    if ('errors' in built) { setErrors(built.errors); setPhase({ kind: 'edit' }); return }
    const preview = phase.preview
    sending.current = true
    setErrors({})
    setMismatch(false)
    setAttempted(true)
    setPhase({ kind: 'recording', preview })
    try {
      const result = await api.recordManualSale({ ...built.input, idempotencyKey: key.current })
      void invalidateAfterSalesWrite(queryClient)
      setPhase({ kind: 'done', result })
    } catch (error) {
      const code = salesErrorCodeOf(error)
      if (code === 'idempotency_mismatch') setMismatch(true)
      setErrors({ form: salesPublicMessage(error) })
      setPhase({ kind: 'preview', preview })
    } finally {
      sending.current = false
    }
  }

  /** A deliberate reset: a new key, and the form is open for changes again (the typed values stay). */
  function startNewForm(clear: boolean) {
    key.current = newIdempotencyKey()
    setAttempted(false)
    setMismatch(false)
    setErrors({})
    if (clear) setFields(emptyFields())
    setPhase({ kind: 'edit' })
  }

  const tryClose = () => { if (busy) return; if (dirty) setConfirmClose(true); else onClose() }
  const preview = phase.kind === 'preview' || phase.kind === 'recording' ? phase.preview : null

  return (
    <>
      <ModalOverlay isOpen onOpenChange={(open) => { if (!open) tryClose() }} isDismissable={!busy} isKeyboardDismissDisabled={busy}>
        <Modal className="max-w-2xl">
          <Dialog aria-label="Record a manual sale">
            <div className="space-y-4 p-6 pb-0">
              <Heading slot="title" className="text-lg font-semibold text-primary">Record a manual sale</Heading>
              <p className="text-sm text-secondary">For a sale made outside any connected marketplace. It takes the units from stock now and, if the product sells out, withdraws its other listings. Nothing is sent until you confirm.</p>

              {phase.kind === 'done' ? (
                <DoneView result={phase.result} headingRef={heading} onOpenConflict={(id) => { onClose(); onOpenConflict(id) }} onOpenSale={(id) => { onClose(); onOpenSale(id, 'Manual sale') }} />
              ) : (
                <form ref={formRef} noValidate aria-label="Manual sale details" onSubmit={check} className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Input label="SKU" name="sku" autoComplete="off" value={fields.sku} onChange={set('sku')} isReadOnly={locked || phase.kind !== 'edit'} isRequired isInvalid={Boolean(errors.sku)} hint={errors.sku ?? 'The product that was sold, for example P-12. The check shows which product it is.'} validationBehavior="aria" />
                    <Input label="Units sold" name="quantity" inputMode="numeric" autoComplete="off" value={fields.quantity} onChange={set('quantity')} isReadOnly={locked || phase.kind !== 'edit'} isRequired isInvalid={Boolean(errors.quantity)} hint={errors.quantity} validationBehavior="aria" />
                    <Input label="Price per unit" name="amount" inputMode="decimal" autoComplete="off" value={fields.amount} onChange={set('amount')} isReadOnly={locked || phase.kind !== 'edit'} isRequired isInvalid={Boolean(errors.amount)} hint={errors.amount ?? 'Exact amount, for example 12.50'} validationBehavior="aria" />
                    <SelectField label="Currency" value={fields.currency} onChange={(e) => set('currency')(e.target.value)} aria-readonly={locked || phase.kind !== 'edit' || undefined} isRequired error={errors.currency}
                      options={[{ value: '', label: 'Choose a currency' }, ...CURRENCY_CODES.map((c) => ({ value: c, label: c }))]} />
                    <Input label="Sold on" name="soldAt" type="datetime-local" value={fields.soldAt} onChange={set('soldAt')} isReadOnly={locked || phase.kind !== 'edit'} isRequired isInvalid={Boolean(errors.soldAt)} hint={errors.soldAt ?? "In this browser's time zone"} validationBehavior="aria" />
                    <SelectField label="Source" value={fields.source} onChange={(e) => set('source')(e.target.value)} aria-readonly={locked || phase.kind !== 'edit' || undefined} options={SOURCES.map((s) => ({ value: s, label: SALE_SOURCE_LABEL[s]! }))} />
                  </div>
                  <TextArea label="Note" name="reason" rows={2} value={fields.reason} onChange={set('reason')} isReadOnly={locked || phase.kind !== 'edit'} isRequired isInvalid={Boolean(errors.reason)} hint={errors.reason ?? 'Who bought it and how, for your records. Kept in the history.'} validationBehavior="aria" />
                  {phase.kind === 'edit' && <Button type="submit" size="md" color="secondary">Check what would happen</Button>}
                  {phase.kind === 'previewing' && <p role="status" className="text-sm text-secondary">Checking what would happen…</p>}
                </form>
              )}

              {preview && <PreviewView preview={preview} headingRef={heading} quantity={Number(fields.quantity)} />}
              {errors.form && <p role="alert" className="text-sm text-error-primary">{errors.form}{attempted && !mismatch ? ' Press confirm again: the same request is reused, so the sale is recorded only once.' : ''}</p>}
              {mismatch && <Button size="sm" color="secondary" onPress={() => startNewForm(false)}>Start a new form</Button>}

              <div className="sticky bottom-0 -mx-6 space-y-3 rounded-b-[inherit] bg-primary px-6 pt-2 pb-6">
                <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                  {phase.kind === 'done' ? (
                    <>
                      <Button color="secondary" size="md" onPress={() => startNewForm(true)}>Record another sale</Button>
                      <Button color="primary" size="md" onPress={onClose} autoFocus>Close</Button>
                    </>
                  ) : (
                    <>
                      <Button color="secondary" size="md" onPress={tryClose} isDisabled={busy} autoFocus>Cancel</Button>
                      {preview && !attempted && <Button color="secondary" size="md" onPress={() => setPhase({ kind: 'edit' })} isDisabled={busy}>Back to edit</Button>}
                      {preview && attempted && !busy && <Button color="secondary" size="md" onPress={() => startNewForm(false)}>Start a new form</Button>}
                      {preview && <Button color="primary" size="md" onPress={() => void record()} isLoading={phase.kind === 'recording'} showTextWhileLoading>{`Confirm: record ${Number(fields.quantity)} ${Number(fields.quantity) === 1 ? 'unit' : 'units'} sold`}</Button>}
                    </>
                  )}
                </div>
              </div>
            </div>
          </Dialog>
        </Modal>
      </ModalOverlay>
      <ConfirmDialog isOpen={confirmClose} onOpenChange={setConfirmClose} title="Discard this sale?" confirmLabel="Discard and close" destructive onConfirm={() => { setConfirmClose(false); onClose() }}>
        <p>The sale has not been recorded. Closing discards what you typed.</p>
      </ConfirmDialog>
      {guard}
    </>
  )
}

function PreviewView({ preview, headingRef, quantity }: { preview: ManualSalePreviewDto; headingRef: RefObject<HTMLHeadingElement | null>; quantity: number }) {
  const s = preview.stock
  return (
    <div role="group" aria-label="What recording this sale would do" className="space-y-3 rounded-lg border border-secondary p-3 text-sm">
      <h3 ref={headingRef} tabIndex={-1} className="text-md font-semibold text-primary outline-hidden">What would happen</h3>
      <p className="text-secondary"><span className="font-medium text-primary">{preview.product.sku}</span>{preview.product.title ? `, ${preview.product.title}` : ''} ({productStatusLabel(preview.product.status)}). Total {formatPrice(preview.total)} for {quantity} {quantity === 1 ? 'unit' : 'units'}.</p>
      {preview.currencyDiffersFromProduct && <Notice tone="warning" title="Different currency">The sale is in another currency than the product. Amounts are kept in the currency you chose and are never converted.</Notice>}
      <ul className="list-disc space-y-1 pl-5 text-secondary">
        <li>Stock goes from {preview.product.onHand} to {s.after.onHand} on hand ({s.after.available} available). {stockOutcomeText(s.outcome)}</li>
        {s.becomesSold && <li>The product becomes Sold because nothing is left.</li>}
      </ul>
      {s.createsConflict && (
        <Notice tone="warning" title="Not enough stock: this creates an order conflict">
          Only {s.allocated} of {s.requested} units are in stock, so {s.unfulfilled} {s.unfulfilled === 1 ? 'unit' : 'units'} would be kept as an order conflict for you to settle. Stock never goes below zero, and nothing is cancelled or refunded.
        </Notice>
      )}
      {preview.delists.length > 0 ? (
        <div className="space-y-1">
          <h4 className="font-semibold text-primary">Listings that would be withdrawn</h4>
          <ul aria-label="Listings that would be withdrawn" className="divide-y divide-secondary rounded-lg border border-secondary">
            {preview.delists.map((d) => (
              <li key={d.listingId} className="space-y-1 p-2">
                <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium text-primary">{d.displayName}</span><Badge type="pill-color" size="sm" color={delistDecisionTone(d.decision)}>{delistDecisionText(d.decision)}</Badge></div>
                {d.blocks.length > 0 && <ul className="list-disc pl-5 text-xs text-secondary">{d.blocks.map((b) => <li key={b}>{removalCodeText(b)}</li>)}</ul>}
              </li>
            ))}
          </ul>
        </div>
      ) : <p className="text-secondary">{s.exhausted ? 'No other listing is live, so nothing needs to be withdrawn.' : 'No other listing would be withdrawn: stock is left.'}</p>}
      {preview.quantityUpdates.length > 0 && <p className="text-secondary">{preview.quantityUpdates.length} other {preview.quantityUpdates.length === 1 ? 'listing keeps' : 'listings keep'} selling and {preview.quantityUpdates.length === 1 ? 'is' : 'are'} told the new quantity.</p>}
    </div>
  )
}

function DoneView({ result, headingRef, onOpenConflict, onOpenSale }: { result: RecordManualSaleResultDto; headingRef: RefObject<HTMLHeadingElement | null>; onOpenConflict: (conflictId: string) => void; onOpenSale: (orderLineId: string) => void }) {
  const conflict = result.outcome === 'conflict'
  return (
    <div role="status" className="space-y-3 rounded-lg border border-secondary bg-secondary p-3 text-sm">
      <h3 ref={headingRef} tabIndex={-1} className="text-md font-semibold text-primary outline-hidden">{result.replayed ? 'Already recorded' : conflict ? 'Recorded as an order conflict' : 'Sale recorded'}</h3>
      {result.replayed && <p className="text-secondary">This sale was already recorded with this form. Nothing new was written.</p>}
      {conflict ? (
        <p className="text-secondary">Only {result.allocated} {result.allocated === 1 ? 'unit was' : 'units were'} in stock, so {result.unfulfilled} could not be fulfilled. That part is kept as an order conflict for you to settle. Stock was not taken below zero and nothing was cancelled or refunded.</p>
      ) : <p className="text-secondary">{result.allocated} {result.allocated === 1 ? 'unit' : 'units'} taken from stock.</p>}
      <p className="text-secondary">Stock is now {result.product.onHand} on hand, {result.product.available} available. The product is {productStatusLabel(result.product.status)}.{result.becameSold ? ' It became Sold because nothing is left.' : ''}</p>
      {result.delists.length > 0 && (
        <ul aria-label="Withdrawal of other listings" className="list-disc space-y-0.5 pl-5 text-secondary">
          {result.delists.map((d) => <li key={d.listingId}>{delistDecisionText(d.decision)}{d.blocks.length > 0 ? `: ${d.blocks.map(removalCodeText).join(' ')}` : ''}</li>)}
        </ul>
      )}
      {result.quantitySynced > 0 && <p className="text-secondary">{result.quantitySynced} other {result.quantitySynced === 1 ? 'listing is' : 'listings are'} being told the new quantity.</p>}
      <div className="flex flex-wrap gap-3">
        {conflict && result.conflictId && <Button size="sm" color="secondary" onPress={() => onOpenConflict(result.conflictId!)}>Open the conflict</Button>}
        <Button size="sm" color="secondary" onPress={() => onOpenSale(result.orderLineId)}>Open the sale</Button>
      </div>
    </div>
  )
}
