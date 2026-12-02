import { FilterLines, SearchLg } from '@untitledui/icons'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { FULFILMENT_STATES, PAYMENT_STATES } from '@marketplace/domain'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { atLeast, useBreakpoint, type Breakpoint } from '@/hooks/use-breakpoint'
import { salesFilterCount, hasSalesFilters, MATCH_VALUES, type SalesSearch } from '@/lib/sales'
import { CONFLICT_DISPLAY, FULFILMENT_DISPLAY, MATCH_DISPLAY, PAYMENT_DISPLAY } from '@/lib/sales-messages'
import type { SalesAccountChoice } from '@/lib/sales-api'
import { SelectField } from './form-fields'
import { SEARCH_DEBOUNCE_MS } from './products-toolbar'

const SORTS = [
  { value: 'ordered:desc', label: 'Newest first' },
  { value: 'ordered:asc', label: 'Oldest first' },
  { value: 'order:asc', label: 'Order reference A to Z' },
  { value: 'order:desc', label: 'Order reference Z to A' },
  { value: 'sku:asc', label: 'SKU A to Z' },
  { value: 'sku:desc', label: 'SKU Z to A' },
] as const

const MANUAL = 'manual'

/** Filters of the Orders tab. All of them live in the URL; the server filters, sorts and pages. Dates are days in this browser's time zone. */
export function SalesToolbar({ search, accounts, onChange, onClear, breakpoint }: {
  search: SalesSearch
  accounts: SalesAccountChoice[]
  onChange: (change: Partial<SalesSearch>, options?: { replace?: boolean }) => void
  onClear: () => void
  breakpoint?: Breakpoint
}) {
  const measured = useBreakpoint()
  const narrow = !atLeast(breakpoint ?? measured, 'sm')
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const [text, setText] = useState(search.q ?? '')
  const lastSent = useRef(search.q ?? '')

  useEffect(() => {
    if ((search.q ?? '') !== lastSent.current) {
      lastSent.current = search.q ?? ''
      setText(search.q ?? '')
    }
  }, [search.q])
  useEffect(() => {
    const next = text.trim()
    if (next === (search.q ?? '')) return
    const timer = setTimeout(() => {
      lastSent.current = next
      onChange({ q: next || undefined }, { replace: true })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [text, search.q, onChange])
  function submit(event: FormEvent) {
    event.preventDefault()
    lastSent.current = text.trim()
    onChange({ q: text.trim() || undefined }, { replace: true })
  }

  const real = accounts.filter((a) => a.providerKey !== MANUAL)
  const providers = [...new Map(real.map((a) => [a.providerKey, a.providerName ?? a.providerKey])).entries()]
  const accountOptions = [{ value: '', label: 'All accounts' }, ...real.map((a) => ({ value: a.id, label: a.label })) ]
  if (search.account && !real.some((a) => a.id === search.account)) accountOptions.push({ value: search.account, label: 'An account that is no longer listed' })
  const providerOptions = [{ value: '', label: 'All providers' }, ...providers.map(([key, name]) => ({ value: key, label: name })), { value: MANUAL, label: 'Manual sales' }]
  if (search.provider && search.provider !== MANUAL && !providers.some(([k]) => k === search.provider)) providerOptions.push({ value: search.provider, label: search.provider })
  const sortValue = `${search.sort ?? 'ordered'}:${search.dir ?? 'desc'}`
  const count = salesFilterCount(search)

  const fields = (
    <div id={panelId} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <SelectField label="Account" value={search.account ?? ''} onChange={(e) => onChange({ account: e.target.value || undefined })} options={accountOptions} />
      <SelectField label="Provider" value={search.provider ?? ''} onChange={(e) => onChange({ provider: e.target.value || undefined })} options={providerOptions} />
      <SelectField label="Payment" value={search.payment ?? ''} onChange={(e) => onChange({ payment: (e.target.value || undefined) as SalesSearch['payment'] })}
        options={[{ value: '', label: 'Any payment state' }, ...PAYMENT_STATES.map((s) => ({ value: s, label: PAYMENT_DISPLAY[s]!.label }))]} />
      <SelectField label="Fulfilment" value={search.fulfilment ?? ''} onChange={(e) => onChange({ fulfilment: (e.target.value || undefined) as SalesSearch['fulfilment'] })}
        options={[{ value: '', label: 'Any fulfilment state' }, ...FULFILMENT_STATES.map((s) => ({ value: s, label: FULFILMENT_DISPLAY[s]!.label }))]} />
      <SelectField label="Match" value={search.match ?? ''} onChange={(e) => onChange({ match: (e.target.value || undefined) as SalesSearch['match'] })}
        options={[{ value: '', label: 'Matched and unmatched' }, ...MATCH_VALUES.map((s) => ({ value: s, label: MATCH_DISPLAY[s]!.label }))]} />
      <SelectField label="Conflict" value={search.conflict ?? ''} onChange={(e) => onChange({ conflict: (e.target.value || undefined) as SalesSearch['conflict'] })}
        options={[{ value: '', label: 'Any conflict state' }, ...(['open', 'resolved', 'dismissed', 'none'] as const).map((s) => ({ value: s, label: CONFLICT_DISPLAY[s]!.label }))]} />
      <Input label="From" type="date" value={search.from ?? ''} onChange={(v) => onChange({ from: v || undefined })} hint="First day, in this browser's time zone" />
      <Input label="To" type="date" value={search.to ?? ''} onChange={(v) => onChange({ to: v || undefined })} hint="Last day, included" />
      <SelectField label="Sort" value={sortValue} onChange={(e) => {
        const [sort, dir] = e.target.value.split(':') as [SalesSearch['sort'], SalesSearch['dir']]
        onChange({ sort, dir })
      }} options={SORTS.map((s) => ({ value: s.value, label: s.label }))} />
    </div>
  )
  return (
    <div className="space-y-3">
      <form role="search" aria-label="Search the sales" onSubmit={submit}>
        <Input label="Search" icon={SearchLg} placeholder="Order reference or SKU" value={text} onChange={setText} type="search" />
      </form>
      {narrow ? (
        <>
          <Button size="md" color="secondary" iconLeading={FilterLines} aria-expanded={open} aria-controls={open ? panelId : undefined} onPress={() => setOpen((o) => !o)}>
            {count > 0 ? `Filters (${count} active)` : 'Filters'}
          </Button>
          {open && fields}
        </>
      ) : fields}
      {hasSalesFilters(search) && <Button size="sm" color="link-gray" className="min-h-6" onPress={onClear}>Clear all filters</Button>}
    </div>
  )
}
