import { ChevronLeft } from '@untitledui/icons'
import { useRef, useState, type FormEvent } from 'react'
import { ProductFields } from '@/components/app/product-fields'
import { ErrorState, PageHeader } from '@/components/app/states'
import { Button } from '@/components/base/buttons/button'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { errorCode, publicMessage } from '@/lib/messages'
import { changedFields, emptyForm, validateCreateForm, type FieldErrors, type ProductFormValues } from '@/lib/product-form'
import type { CreateProductInput } from '@/server/product-schemas'

/** Server error codes that belong to one field of the form. */
const CODE_FIELD: Record<string, keyof ProductFormValues> = { sku_taken: 'sku', currency_required: 'currency', currency_mismatch: 'currency', stock_rejected: 'initialStock' }

/**
 * Add product. Only a failure of `create` says "not created". Once it succeeded the product exists: later failures (refreshing the list,
 * opening the page) never allow a second create.
 */
export function NewProductView({ defaultCurrency, create, afterCreate, open }: {
  defaultCurrency: string | null
  create: (input: CreateProductInput) => Promise<{ product: { id: string } }>
  afterCreate: () => Promise<unknown>
  open: (id: string) => Promise<unknown>
}) {
  const initial = useRef(emptyForm(defaultCurrency)).current
  const [values, setValues] = useState<ProductFormValues>(initial)
  const [errors, setErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | undefined>()
  const [followUp, setFollowUp] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [createdId, setCreatedId] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)

  const dirty = !createdId && (changedFields(initial, values).length > 0 || values.sku !== initial.sku || values.initialStock !== initial.initialStock)
  const { dialog: guard, bypass } = useUnsavedGuard(dirty)

  const onChange = <K extends keyof ProductFormValues>(field: K, value: ProductFormValues[K]) => {
    setValues((current) => ({ ...current, [field]: value }))
    if (errors[field]) setErrors((current) => ({ ...current, [field]: undefined }))
  }
  const focusFirstError = () => requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())

  const openCreated = async (id: string) => {
    try {
      await open(id)
    } catch {
      setFollowUp('The product was created, but its page could not open. Find it in the product list.')
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (createdId) return void (await openCreated(createdId))
    setFormError(undefined)
    const result = validateCreateForm(values)
    if (!result.ok) {
      setErrors(result.errors)
      focusFirstError()
      return
    }
    setBusy(true)
    let id: string
    try {
      id = (await create(result.input)).product.id
    } catch (error) {
      const code = errorCode(error)
      const field = code ? CODE_FIELD[code] : undefined
      if (field) {
        setErrors({ [field]: publicMessage(error) })
        focusFirstError()
      } else setFormError(publicMessage(error))
      setBusy(false)
      return
    }
    setCreatedId(id)
    bypass()
    try {
      await afterCreate()
    } catch {
      /* the list refreshes when it opens */
    }
    await openCreated(id)
    setBusy(false)
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {guard}
      <PageHeader
        breadcrumb={<Button href="/products" size="sm" color="link-gray" iconLeading={ChevronLeft}>Products</Button>}
        title="Add product"
        description="Create a product by hand. It starts as an unlisted draft; add photos on the next page."
      />
      <form ref={formRef} onSubmit={submit} noValidate className="space-y-8" aria-label="Add product" aria-busy={busy}>
        <p className="text-sm text-tertiary">
          <span aria-hidden="true" className="text-brand-tertiary">*</span> marks a required field.
        </p>
        <ProductFields values={values} errors={errors} onChange={onChange} mode="create" readOnly={busy || Boolean(createdId)} />
        {formError && <ErrorState title="The product was not created" message={formError} />}
        {followUp && <ErrorState title="Product created" message={followUp} actions={createdId ? <Button href={`/products/${createdId}`} size="sm" color="secondary">Open product</Button> : undefined} />}
        <div className="flex flex-col-reverse gap-3 border-t border-secondary pt-5 sm:flex-row sm:justify-end">
          <Button href="/products" color="secondary" size="md">Cancel</Button>
          <Button type="submit" size="md" isLoading={busy} isDisabled={Boolean(createdId) && !followUp} showTextWhileLoading>{busy ? 'Creating…' : createdId ? 'Open product' : 'Create product'}</Button>
        </div>
      </form>
    </div>
  )
}
