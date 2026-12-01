import { FilterLines, SearchLg } from '@untitledui/icons'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { atLeast, useBreakpoint, type Breakpoint } from '@/hooks/use-breakpoint'
import { DRIFT_VALUES, PRODUCT_STATUS_VALUES, STATE_DISPLAY, hasListingFilters, type ListingsSearch } from '@/lib/listings'
import { CELL_STATES } from '@marketplace/domain'
import type { AccountColumnDto } from '@/server/listing-dto'
import { SelectField } from './form-fields'
import { SEARCH_DEBOUNCE_MS } from './products-toolbar'

const PRODUCT_STATUS_LABEL = { UNLISTED: 'Unlisted', LISTED: 'Listed', SOLD: 'Sold' } as const
const DRIFT_LABEL = { any: 'Any', drifted: 'Differs from marketplace', clean: 'No difference' } as const

/** Filters of the Listings screen: account, provider, product state, listing state, drift and search. All of them live in the URL; the server filters. */
export function ListingsToolbar({ search, accounts, onChange, onClear, breakpoint }: {
  search: ListingsSearch
  /** Every enabled account (the choices); providers are derived from them. */
  accounts: AccountColumnDto[]
  onChange: (change: Partial<ListingsSearch>, options?: { replace?: boolean }) => void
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

  const providers = [...new Map(accounts.map((a) => [a.providerKey, a.provider.known ? (a.provider.name ?? a.providerKey) : a.providerKey])).entries()]
  const accountOptions = [{ value: '', label: 'All accounts' }, ...accounts.map((a) => ({ value: a.id, label: a.displayName }))]
  if (search.account && !accounts.some((a) => a.id === search.account)) accountOptions.push({ value: search.account, label: 'An account that is not enabled' })
  const providerOptions = [{ value: '', label: 'All providers' }, ...providers.map(([key, name]) => ({ value: key, label: name }))]
  if (search.provider && !providers.some(([k]) => k === search.provider)) providerOptions.push({ value: search.provider, label: search.provider })
  const count = [search.account, search.provider, search.status, search.state, search.drift && search.drift !== 'any' ? search.drift : undefined].filter(Boolean).length

  const selects = (
    <div id={panelId} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <SelectField label="Account" value={search.account ?? ''} onChange={(e) => onChange({ account: e.target.value || undefined })} options={accountOptions} />
      <SelectField label="Provider" value={search.provider ?? ''} onChange={(e) => onChange({ provider: e.target.value || undefined })} options={providerOptions} />
      <SelectField label="Product state" value={search.status ?? ''} onChange={(e) => onChange({ status: (e.target.value || undefined) as ListingsSearch['status'] })}
        options={[{ value: '', label: 'Any product state' }, ...PRODUCT_STATUS_VALUES.map((s) => ({ value: s, label: PRODUCT_STATUS_LABEL[s] }))]} />
      <SelectField label="Listing state" value={search.state ?? ''} onChange={(e) => onChange({ state: (e.target.value || undefined) as ListingsSearch['state'] })}
        options={[{ value: '', label: 'Any listing state' }, ...CELL_STATES.map((s) => ({ value: s, label: STATE_DISPLAY[s].label }))]} />
      <SelectField label="Drift" value={search.drift ?? 'any'} onChange={(e) => onChange({ drift: e.target.value as ListingsSearch['drift'] })} options={DRIFT_VALUES.map((d) => ({ value: d, label: DRIFT_LABEL[d] }))} />
    </div>
  )
  return (
    <div className="space-y-3">
      <form role="search" aria-label="Search the listings" onSubmit={submit}>
        <Input label="Search" icon={SearchLg} placeholder="SKU, title or keyword" value={text} onChange={setText} type="search" />
      </form>
      {narrow ? (
        <>
          <Button size="md" color="secondary" iconLeading={FilterLines} aria-expanded={open} aria-controls={open ? panelId : undefined} onPress={() => setOpen((o) => !o)}>
            {count > 0 ? `Filters (${count} active)` : 'Filters'}
          </Button>
          {open && selects}
        </>
      ) : selects}
      {hasListingFilters(search) && <Button size="sm" color="link-gray" className="min-h-6" onPress={onClear}>Clear all filters</Button>}
    </div>
  )
}
