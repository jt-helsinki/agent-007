import { Input } from '@/components/base/input/input'
import { TextArea } from '@/components/base/textarea/textarea'
import { CURRENCY_CODES, priceExample, type FieldErrors, type ProductFormValues } from '@/lib/product-form'
import { FormSection, SelectField } from './form-fields'

type Props = {
  values: ProductFormValues
  errors: FieldErrors
  onChange: <K extends keyof ProductFormValues>(field: K, value: ProductFormValues[K]) => void
  mode: 'create' | 'edit'
  /** While saving: fields stay focusable but cannot change (read-only, not disabled, so focus is never lost). */
  readOnly?: boolean
  /** Why the currency cannot be chosen freely (edit: changing it clears the amounts). */
  currencyHint?: string
}

const CURRENCY_OPTIONS = CURRENCY_CODES.map((code) => ({ value: code, label: code }))

/** The fields shared by the add-product form and the detail editor, grouped in labelled sections. Errors are inline, tied to their control. */
export function ProductFields({ values, errors, onChange: change, mode, readOnly, currencyHint }: Props) {
  const onChange: Props['onChange'] = (field, value) => {
    if (!readOnly) change(field, value)
  }
  const text = (field: keyof ProductFormValues, label: string, extra: { required?: boolean; hint?: string; inputMode?: 'decimal' | 'numeric'; maxLength?: number; placeholder?: string } = {}) => (
    <Input
      label={label}
      name={field}
      value={values[field]}
      onChange={(value) => onChange(field, value)}
      isRequired={extra.required}
      isInvalid={Boolean(errors[field])}
      isReadOnly={readOnly}
      hint={errors[field] ?? extra.hint}
      inputMode={extra.inputMode}
      maxLength={extra.maxLength}
      placeholder={extra.placeholder}
      autoComplete="off"
      validationBehavior="aria"
    />
  )
  return (
    <div className="space-y-8">
      <FormSection title="Product" description="What the item is. Title and description are shared by every marketplace until a listing overrides them.">
        {mode === 'create' && text('sku', 'SKU', { hint: 'Leave blank to generate one (P-1, P-2, …).', maxLength: 64 })}
        <div className={mode === 'create' ? '' : 'sm:col-span-2'}>{text('originalTitle', 'Original title', { required: true, maxLength: 200, hint: 'The item as you know it. Kept as the record of what you first entered.' })}</div>
        <div className="sm:col-span-2">{text('title', 'Title', { maxLength: 200, hint: 'The title used for listings. Leave blank to use the original title.' })}</div>
        <div className="sm:col-span-2">
          <TextArea
            label="Description"
            name="description"
            value={values.description}
            onChange={(value) => onChange('description', value)}
            isInvalid={Boolean(errors.description)}
            isReadOnly={readOnly}
            hint={errors.description}
            rows={5}
            validationBehavior="aria"
          />
        </div>
        {text('category', 'Category', { maxLength: 100 })}
        {text('condition', 'Condition', { maxLength: 60, placeholder: 'For example New, Used, Refurbished' })}
        {text('location', 'Storage location', { maxLength: 100, hint: 'Where the item is kept, for picking.' })}
        {text('keywords', 'Keywords', { hint: 'Separate with commas.' })}
      </FormSection>

      <FormSection title="Price and stock" description="Money is exact: amounts are stored in the smallest unit of the currency, with no conversion between currencies.">
        <SelectField
          label="Currency"
          name="currency"
          isRequired
          aria-readonly={readOnly || undefined}
          value={values.currency}
          onChange={(event) => onChange('currency', event.target.value)}
          options={mode === 'create' ? [{ value: '', label: 'Choose a currency' }, ...CURRENCY_OPTIONS] : CURRENCY_OPTIONS}
          error={errors.currency}
          hint={errors.currency ? undefined : (currencyHint ?? (mode === 'create' ? 'The workspace has no default currency yet, so choose the one this product is priced in.' : undefined))}
        />
        {mode === 'create' ? text('initialStock', 'Initial stock', { required: true, inputMode: 'numeric', hint: 'Units you have now. Most one-of-a-kind items: 1.' }) : <span className="hidden sm:block" />}
        {text('defaultPrice', 'Price', { inputMode: 'decimal', hint: values.currency ? `Default selling price in ${values.currency}, for example ${priceExample(values.currency)}.` : 'Choose a currency first.' })}
        {text('cost', 'Cost', { inputMode: 'decimal', hint: 'What you paid. Used for profit reports later.' })}
      </FormSection>
    </div>
  )
}
