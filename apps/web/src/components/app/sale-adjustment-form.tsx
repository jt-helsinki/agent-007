import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { TextArea } from '@/components/base/textarea/textarea'
import { invalidateAfterSalesWrite, useSalesContext } from '@/hooks/use-sales'
import { formatPrice } from '@/lib/format'
import { newIdempotencyKey, noteError, parseAmount, salesErrorCodeOf, salesPublicMessage } from '@/lib/sales'
import { financeTypeLabel } from '@/lib/sales-messages'
import type { AdjustmentResultDto, SaleDetailDto } from '@/server/sales-dto'
import { SelectField } from './form-fields'
import { Notice } from './states'

const KINDS = ['fee', 'refund', 'shipping', 'adjustment'] as const
type Kind = (typeof KINDS)[number]
const KIND_HELP: Record<Kind, string> = {
  fee: 'A marketplace fee you paid. Enter it as a negative amount, for example -1.50.',
  refund: 'Money you paid back to the buyer. Enter it as a negative amount. This does not put units back in stock.',
  shipping: 'Shipping income (positive) or shipping cost (negative).',
  adjustment: 'Any other correction, positive for money you gain, negative for money you lose.',
}

/**
 * A finance correction for one sale line (append-only: it adds an entry, past entries are never edited). It is a FINANCE event only: it does not change the
 * order's state, does not put units back in stock and does not publish anything. One idempotency key per form instance, kept across retries.
 */
export function SaleAdjustmentForm({ detail, onDirty }: { detail: SaleDetailDto; onDirty: (dirty: boolean) => void }) {
  const { api, queryClient } = useSalesContext()
  const currency = detail.sale.gross.currency
  const [kind, setKind] = useState<Kind>('fee')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [errors, setErrors] = useState<{ amount?: string; reason?: string; form?: string }>({})
  const [busy, setBusy] = useState(false)
  const [mismatch, setMismatch] = useState(false)
  const [result, setResult] = useState<AdjustmentResultDto | null>(null)
  const key = useRef(newIdempotencyKey())
  const sending = useRef(false)
  const resultHeading = useRef<HTMLHeadingElement>(null)
  const formRef = useRef<HTMLFormElement>(null)

  const dirty = amount.trim() !== '' || reason.trim() !== ''
  useEffect(() => { onDirty(dirty); return () => onDirty(false) }, [dirty, onDirty])
  useEffect(() => { if (result) resultHeading.current?.focus() }, [result])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (sending.current) return
    const parsed = parseAmount(amount, currency, { allowNegative: true })
    const next = { amount: parsed.ok ? undefined : parsed.error, reason: noteError(reason, 'reason') }
    setErrors(next)
    if (!parsed.ok || next.reason) {
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
      return
    }
    sending.current = true
    setBusy(true)
    setMismatch(false)
    try {
      const answer = await api.recordAdjustment({ orderLineId: detail.sale.orderLineId, kind, amount: parsed.money, reason: reason.trim(), idempotencyKey: key.current })
      setResult(answer)
      setAmount('')
      setReason('')
      setErrors({})
      key.current = newIdempotencyKey()
      void invalidateAfterSalesWrite(queryClient)
    } catch (error) {
      const code = salesErrorCodeOf(error)
      const text = salesPublicMessage(error)
      if (code === 'sign_not_allowed' || code === 'zero_amount' || code === 'currency_mismatch') setErrors({ amount: text })
      else setErrors({ form: text })
      if (code === 'idempotency_mismatch') setMismatch(true)
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      {result && (
        <div role="status" className="space-y-1 rounded-lg border border-secondary bg-secondary p-3 text-sm">
          <h4 ref={resultHeading} tabIndex={-1} className="font-semibold text-primary outline-hidden">{result.replayed ? 'Already recorded' : 'Correction recorded'}</h4>
          <p className="text-secondary">
            {financeTypeLabel(result.entry.entryType)}: {formatPrice(result.entry.amount)} was added to the timeline as a new entry.{' '}
            Stock and the order state were not changed.
          </p>
        </div>
      )}
      <form ref={formRef} onSubmit={submit} noValidate aria-label="Record a finance correction" className="space-y-4">
        <Notice title="Corrections are added, never edited">
          Each correction becomes a new entry with your reason. Earlier entries stay as they were, so the history is complete. A correction is a finance event only: it does not change the order, put units back in stock or publish anything.
        </Notice>
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField label="Type" value={kind} onChange={(e) => !busy && setKind(e.target.value as Kind)} aria-readonly={busy || undefined} hint={KIND_HELP[kind]}
            options={KINDS.map((k) => ({ value: k, label: financeTypeLabel(k) }))} />
          <Input label={`Amount in ${currency}`} name="amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(v) => !busy && setAmount(v)} isReadOnly={busy} isRequired
            isInvalid={Boolean(errors.amount)} hint={errors.amount ?? 'Signed, in the currency of this sale. Negative is money you lose.'} validationBehavior="aria" />
        </div>
        <TextArea label="Reason" name="reason" rows={3} value={reason} onChange={(v) => !busy && setReason(v)} isReadOnly={busy} isRequired isInvalid={Boolean(errors.reason)}
          hint={errors.reason ?? 'Why you are recording this. It is kept with the entry and in the history.'} validationBehavior="aria" />
        {errors.form && <p role="alert" className="text-sm text-error-primary">{errors.form}</p>}
        {mismatch && <Button size="sm" color="secondary" onPress={() => { key.current = newIdempotencyKey(); setMismatch(false); setErrors({}) }}>Start a new form</Button>}
        <Button type="submit" size="md" isLoading={busy} showTextWhileLoading>Record correction</Button>
      </form>
    </div>
  )
}
