import { RefreshCcw01 } from '@untitledui/icons'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { TextArea } from '@/components/base/textarea/textarea'
import { CURRENCY_CODES } from '@/lib/product-form'
import { effectiveText, inheritedText, type OverrideDraft } from '@/lib/listings'
import { CHANNEL_FIELD_LABEL } from '@/lib/listing-messages'
import type { ChannelFieldDto } from '@/server/listing-dto'
import { SelectField } from './form-fields'

const HINTS: Partial<Record<ChannelFieldDto['field'], string>> = {
  keywords: 'Separate with commas.',
  attributes: 'A JSON object, for example {"Material": "Brass"}. Entries replace the product\'s attribute of the same name.',
  policies: 'A JSON object of policy kind to id, for example {"returns": "policy-12"}.',
  price: 'Leave blank to use the product price.',
}
const CURRENCIES = CURRENCY_CODES.map((c) => ({ value: c, label: c }))

/**
 * One overridable field: where the value comes from (inherited from the product or overridden for this account), the shared value,
 * an input for this account's own value, what would be published, and "Reset to inherited". While saving it is read-only (not disabled).
 */
export function ChannelFieldEditor({ field, draft, base, error, readOnly, shippingProfiles, onChange, onChangeCurrency, onReset }: {
  field: ChannelFieldDto
  draft: OverrideDraft
  base: OverrideDraft
  error?: string
  readOnly: boolean
  shippingProfiles: { id: string; name: string }[]
  onChange: (value: string) => void
  onChangeCurrency: (currency: string) => void
  onReset: () => void
}) {
  const name = field.field
  const label = CHANNEL_FIELD_LABEL[name]
  const value = draft[name]
  const overridden = value.trim() !== ''
  const changed = value.trim() !== base[name].trim() || (name === 'price' && overridden && draft.priceCurrency !== base.priceCurrency)
  const shared = inheritedText(field)
  const hint = error ?? HINTS[name]
  const common = { label, value, onChange: (v: string) => !readOnly && onChange(v), isReadOnly: readOnly, isInvalid: Boolean(error), hint, placeholder: 'Uses the shared value', validationBehavior: 'aria' as const }

  let control
  if (name === 'description') control = <TextArea {...common} rows={5} />
  else if (name === 'attributes' || name === 'policies') control = <TextArea {...common} rows={4} textAreaClassName="font-mono" />
  else if (name === 'shipping' && shippingProfiles.length > 0) {
    const known = shippingProfiles.some((p) => p.id === value)
    control = (
      <SelectField
        label={label} value={value} aria-readonly={readOnly || undefined} error={error}
        onChange={(e) => !readOnly && onChange(e.target.value)}
        options={[{ value: '', label: 'No shipping profile' }, ...(value && !known ? [{ value, label: `${value} (not among the loaded profiles)` }] : []), ...shippingProfiles.map((p) => ({ value: p.id, label: p.name }))]}
      />
    )
  } else if (name === 'price') {
    control = (
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <Input {...common} inputMode="decimal" autoComplete="off" />
        <SelectField label="Currency" value={draft.priceCurrency} aria-readonly={readOnly || undefined} onChange={(e) => !readOnly && onChangeCurrency(e.target.value)} options={[{ value: '', label: 'Choose' }, ...CURRENCIES]} />
      </div>
    )
  } else control = <Input {...common} autoComplete="off" />

  return (
    <div className="space-y-2 rounded-lg border border-secondary p-3" data-field={name}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge type="pill-color" size="sm" color={overridden ? 'brand' : 'gray'}>{overridden ? 'Overridden for this account' : 'Inherited from the product'}</Badge>
        {changed && <Badge type="pill-color" size="sm" color="warning">Unsaved</Badge>}
      </div>
      {control}
      <dl className="grid gap-x-3 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
        <dt className="text-tertiary">Shared value</dt>
        <dd className="whitespace-pre-wrap text-secondary [overflow-wrap:anywhere]">{shared || (name === 'shipping' || name === 'policies' ? 'None: the product has no shared value for this.' : 'Nothing')}</dd>
        <dt className="text-tertiary">Saved result</dt>
        <dd className="whitespace-pre-wrap text-secondary [overflow-wrap:anywhere]">{effectiveText(field)}</dd>
      </dl>
      <Button size="sm" color="link-gray" className="min-h-6" iconLeading={RefreshCcw01} isDisabled={!overridden || readOnly} aria-label={`Reset ${label} to inherited`} onPress={onReset}>Reset to inherited</Button>
    </div>
  )
}
