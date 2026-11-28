import { FilterLines, SearchLg } from '@untitledui/icons'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { atLeast, useBreakpoint } from '@/hooks/use-breakpoint'
import { SelectField } from './form-fields'
import {
  activeFilterCount, hasActiveFilters, REVIEW_LABELS, REVIEW_VALUES, SORT_OPTIONS, sortValue, type ProductsSearch,
} from '@/lib/products-search'

export const SEARCH_DEBOUNCE_MS = 350

/**
 * Search box, sort and filters of the Products screen. Every control writes to the URL search params through `onChange`; typing in the
 * search box is debounced and uses `replace` (see the route) so the back button is not filled with one entry per pause. Below the `sm`
 * width the selects sit behind a "Filters" disclosure.
 */
export function ProductsToolbar({ search, categories, conditions, onChange, onSort, onClear, facetsFailed, breakpoint }: {
  search: ProductsSearch
  categories: string[]
  conditions: string[]
  onChange: (change: Partial<ProductsSearch>, options?: { replace?: boolean }) => void
  onSort: (value: string) => void
  onClear: () => void
  facetsFailed?: boolean
  breakpoint?: ReturnType<typeof useBreakpoint>
}) {
  const measured = useBreakpoint()
  const width = breakpoint ?? measured
  const narrow = !atLeast(width, 'sm')
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const [text, setText] = useState(search.q ?? '')
  const lastSent = useRef(search.q ?? '')

  // Back/forward or "Clear filters" changes the URL: follow it.
  useEffect(() => {
    if ((search.q ?? '') !== lastSent.current) {
      lastSent.current = search.q ?? ''
      setText(search.q ?? '')
    }
  }, [search.q])

  // Typing updates the URL after a short pause (the list is searched on the server, so do not send every key).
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

  // The current value must stay selectable even if no product has it any more (facets come from existing products).
  const withCurrent = (list: string[], current?: string) => (current && !list.includes(current) ? [current, ...list] : list)
  const categoryOptions = [{ value: '', label: 'All categories' }, ...withCurrent(categories, search.category).map((c) => ({ value: c, label: c }))]
  const conditionOptions = [{ value: '', label: 'All conditions' }, ...withCurrent(conditions, search.condition).map((c) => ({ value: c, label: c }))]
  const reviewOptions = [{ value: '', label: 'Any review state' }, ...REVIEW_VALUES.map((r) => ({ value: r, label: REVIEW_LABELS[r] }))]
  const count = activeFilterCount(search)

  const selects = (
    <div id={panelId} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <SelectField label="Category" value={search.category ?? ''} onChange={(e) => onChange({ category: e.target.value || undefined })} options={categoryOptions} />
      <SelectField label="Condition" value={search.condition ?? ''} onChange={(e) => onChange({ condition: e.target.value || undefined })} options={conditionOptions} />
      <SelectField label="Review state" value={search.review ?? ''} onChange={(e) => onChange({ review: (e.target.value || undefined) as ProductsSearch['review'] })} options={reviewOptions} />
      <SelectField label="Sort by" value={sortValue(search)} onChange={(e) => onSort(e.target.value)} options={SORT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} />
    </div>
  )

  return (
    <div className="space-y-3">
      <form role="search" aria-label="Search the product list" onSubmit={submit}>
        <Input label="Search" icon={SearchLg} placeholder="SKU, title or keyword" value={text} onChange={setText} type="search" />
      </form>
      {narrow ? (
        <>
          <Button size="md" color="secondary" iconLeading={FilterLines} aria-expanded={open} aria-controls={panelId} onPress={() => setOpen((o) => !o)}>
            {count > 0 ? `Filters and sort (${count} active)` : 'Filters and sort'}
          </Button>
          {open && selects}
        </>
      ) : selects}
      {facetsFailed && <p className="text-sm text-tertiary">Category and condition choices could not be loaded. Search and the other filters still work.</p>}
      {hasActiveFilters(search) && (
        <Button size="sm" color="link-gray" onPress={onClear}>
          Clear all filters
        </Button>
      )}
    </div>
  )
}
