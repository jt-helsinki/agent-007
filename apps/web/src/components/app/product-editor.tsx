import { CheckCircle } from '@untitledui/icons'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/base/buttons/button'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { errorCode, publicMessage } from '@/lib/messages'
import {
  buildPatch, changedFields, describeConflicts, formFromProduct, materialFields, previewEditImpact, rebaseDraft, withCurrency, FIELD_LABELS,
  type FieldErrors, type FormField, type ProductFormValues,
} from '@/lib/product-form'
import type { EditImpactDto, ProductDto, UpdateProductResultDto } from '@/server/product-dto'
import type { UpdateProductInput } from '@/server/product-schemas'
import { ConflictPanel } from './conflict-panel'
import { ProductFields } from './product-fields'
import { ErrorState, Notice } from './states'

type SaveOutcome = { kind: 'saved'; impact: EditImpactDto; changed: string[] } | { kind: 'unchanged' } | null

/**
 * The details form of the product page. `product` is the latest value the page knows (it follows the server); `save` calls the
 * version-checked `updateProduct`. The form keeps the version it was LOADED from (`base`) and sends it as `expectedVersion`:
 * - an answer `version_conflict` (or a remote change noticed while editing) opens the conflict panel with the latest values;
 * - photo edits only move the version, not the fields: they rebase silently.
 */
export function ProductEditor({ product, save, onSaved }: {
  product: ProductDto
  save: (input: UpdateProductInput) => Promise<UpdateProductResultDto>
  onSaved?: (product: ProductDto) => void
}) {
  const [base, setBase] = useState<ProductDto>(product)
  const baseValues = useMemo(() => formFromProduct(base), [base])
  const [draft, setDraft] = useState<ProductFormValues>(() => formFromProduct(product))
  const [errors, setErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState<ProductDto | null>(null)
  const [outcome, setOutcome] = useState<SaveOutcome>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const statusRef = useRef<HTMLDivElement>(null)

  const changed = useMemo(() => changedFields(baseValues, draft), [baseValues, draft])
  const dirty = changed.length > 0
  const { dialog: guard } = useUnsavedGuard(dirty)
  const impact = useMemo(() => previewEditImpact(changed), [changed])

  // Follow the server: a newer version of the product arrived (another tab, or this tab's own photo edit).
  useEffect(() => {
    // Only a NEWER version is followed: a stale prop (older than what this form already saved) must never overwrite the draft.
    if (product.version <= base.version || busy) return
    const theirs = formFromProduct(product)
    if (changedFields(baseValues, theirs).length === 0) {
      setBase(product) // only photos (or nothing visible) changed: rebase silently, keep the draft
    } else if (!dirty) {
      setBase(product)
      setDraft(theirs) // nothing of mine to lose: show the new values
    } else if (!conflict || conflict.version !== product.version) {
      setConflict(product) // both sides edited: never overwrite silently
    }
  }, [product, base.version, busy, baseValues, dirty, conflict])

  const onChange = <K extends keyof ProductFormValues>(field: K, value: ProductFormValues[K]) => {
    setOutcome(null)
    setDraft((current) => (field === 'currency' ? withCurrency(current, baseValues, String(value)) : { ...current, [field]: value }))
    if (errors[field]) setErrors((current) => ({ ...current, [field]: undefined }))
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !dirty) return
    setFormError(undefined)
    setOutcome(null)
    const built = buildPatch(base, draft)
    if (!built.ok) {
      setErrors(built.errors)
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
      return
    }
    setBusy(true)
    try {
      const result = await save({ id: base.id, expectedVersion: base.version, patch: built.patch })
      if (!result.ok) {
        setConflict(result.latest)
        return
      }
      setBase(result.product)
      setDraft(formFromProduct(result.product))
      setConflict(null)
      setErrors({})
      setOutcome(result.unchanged ? { kind: 'unchanged' } : { kind: 'saved', impact: result.editImpact, changed: result.changedFields })
      onSaved?.(result.product)
      // The Save button becomes unavailable (nothing left to save): keep focus inside the form, on the result message.
      requestAnimationFrame(() => statusRef.current?.focus())
    } catch (error) {
      const code = errorCode(error)
      setFormError(code === 'unauthenticated' ? publicMessage(error) : `Your changes were not saved. ${publicMessage(error)}`)
    } finally {
      setBusy(false)
    }
  }

  const conflicts = conflict ? describeConflicts(baseValues, draft, formFromProduct(conflict)) : []

  return (
    <form ref={formRef} onSubmit={submit} noValidate aria-label="Product details" aria-busy={busy} className="space-y-6">
      {guard}
      {conflict && (
        <ConflictPanel
          conflicts={conflicts}
          latestVersion={conflict.version}
          draft={draft}
          onKeepMine={() => {
            const latest = formFromProduct(conflict)
            setDraft(rebaseDraft(baseValues, draft, latest))
            setBase(conflict)
            setConflict(null)
          }}
          onUseLatest={() => {
            setBase(conflict)
            setDraft(formFromProduct(conflict))
            setConflict(null)
            setErrors({})
          }}
          onTakeField={(field: FormField) => setDraft((current) => ({ ...current, [field]: formFromProduct(conflict)[field] }))}
        />
      )}

      <p className="text-sm text-tertiary">
        <span aria-hidden="true" className="text-brand-tertiary">*</span> marks a required field.
      </p>
      <ProductFields
        values={draft}
        errors={errors}
        onChange={onChange}
        mode="edit"
        readOnly={busy}
        currencyHint={draft.currency !== baseValues.currency ? `Changing the currency does not convert amounts. Price and cost were cleared: enter them in ${draft.currency}.` : 'Changing the currency clears price and cost: amounts are never converted.'}
      />

      {Object.keys(product.attributes).length > 0 && (
        <section aria-labelledby="attributes-heading" className="space-y-2">
          <h3 id="attributes-heading" className="text-md font-semibold text-primary">Attributes</h3>
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
            {Object.entries(product.attributes).map(([key, value]) => (
              <div key={key} className="contents">
                <dt className="text-tertiary">{key}</dt>
                <dd className="text-primary break-words">{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
              </div>
            ))}
          </dl>
          <p className="text-sm text-tertiary">Attributes are read-only here for now.</p>
        </section>
      )}

      <div role="status" aria-live="polite">
        {dirty && impact.kind === 'material' && (
          <Notice tone="warning" title="Material edit">
            This changes what buyers see ({materialFields(changed).map((f) => FIELD_LABELS[f].toLowerCase()).join(', ')}). Once listings exist it will need a new approval; none exist yet.
          </Notice>
        )}
      </div>

      {formError && <ErrorState title="Not saved" message={formError} />}
      <div role="status" aria-live="polite" data-testid="save-status" ref={statusRef} tabIndex={-1} className="outline-hidden">
        {outcome?.kind === 'saved' && (
          <Notice icon={CheckCircle} title="Saved">
            Updated {outcome.changed.map((f) => FIELD_LABELS[f as FormField]?.toLowerCase() ?? f).join(', ')}.{' '}
            {outcome.impact.invalidatesApproval ? 'A listing approval would need renewing once listings exist.' : outcome.impact.kind === 'non_material' ? 'This does not affect listing approvals.' : ''}
          </Notice>
        )}
        {outcome?.kind === 'unchanged' && <Notice title="Nothing to save">The values already match the saved product.</Notice>}
      </div>

      <div className="flex flex-col items-start gap-3 border-t border-secondary pt-5 sm:flex-row sm:items-center sm:justify-end">
        <p className="text-sm text-tertiary" id="save-hint">
          {dirty ? `${changed.length} unsaved ${changed.length === 1 ? 'change' : 'changes'}.` : 'No changes to save.'}
        </p>
        <div className="flex gap-3">
          <Button type="button" color="secondary" size="md" isDisabled={!dirty || busy} onPress={() => { setDraft(baseValues); setErrors({}); setFormError(undefined) }}>
            Discard changes
          </Button>
          <Button type="submit" size="md" isDisabled={!dirty} isLoading={busy} showTextWhileLoading aria-describedby="save-hint">
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      </div>
    </form>
  )
}
