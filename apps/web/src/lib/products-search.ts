// The Products screen keeps its whole state in the URL (docs/product-design.md §2): view, search, filters, sort and page.
// This module is pure: it validates the URL parameters, maps them to the server's `ListProductsInput`, and builds the next URL state.
import { z } from 'zod'
import type { ListProductsInput } from '../server/product-schemas'

export const VIEWS = ['all', 'unlisted', 'listed', 'sold'] as const
export type View = (typeof VIEWS)[number]
export const SORT_KEYS = ['created', 'updated', 'sku', 'title', 'price', 'stock'] as const
export type SortKey = (typeof SORT_KEYS)[number]
export const REVIEW_VALUES = ['draft', 'needs_review', 'approved'] as const
export const PAGE_SIZE = 25

export const DEFAULT_SORT: SortKey = 'created'
export const DEFAULT_DIRECTION = 'desc'
/** The first click on a column sorts the way a reader expects: text A to Z, numbers and dates high or new first. */
const FIRST_DIRECTION: Record<SortKey, 'asc' | 'desc'> = { created: 'desc', updated: 'desc', sku: 'asc', title: 'asc', price: 'desc', stock: 'desc' }

const asText = (value: unknown) => (typeof value === 'number' ? String(value) : value)
const text = (max: number) => z.preprocess(asText, z.string().trim().min(1).max(max)).optional().catch(undefined)

export const productsSearchSchema = z.object({
  view: z.enum(VIEWS).optional().catch(undefined),
  q: text(200),
  category: text(100),
  condition: text(60),
  review: z.enum(REVIEW_VALUES).optional().catch(undefined),
  sort: z.enum(SORT_KEYS).optional().catch(undefined),
  dir: z.enum(['asc', 'desc']).optional().catch(undefined),
  page: z.preprocess(asText, z.coerce.number().int().min(1).max(100_000)).optional().catch(undefined),
})
export type ProductsSearch = z.infer<typeof productsSearchSchema>

const VIEW_STATUS = { unlisted: 'UNLISTED', listed: 'LISTED', sold: 'SOLD' } as const

/** URL parameters to the server list input. Server-side everything: search, filters, sort and the page. */
export function searchToListInput(search: ProductsSearch): ListProductsInput {
  const input: ListProductsInput = { page: search.page ?? 1, pageSize: PAGE_SIZE, sort: search.sort ?? DEFAULT_SORT, direction: search.dir ?? DEFAULT_DIRECTION }
  if (search.view && search.view !== 'all') input.statuses = [VIEW_STATUS[search.view]]
  if (search.q) input.search = search.q
  if (search.category) input.categories = [search.category]
  if (search.condition) input.conditions = [search.condition]
  if (search.review) input.reviewStatuses = [search.review]
  return input
}

/** Drops values that equal the defaults so URLs stay short and equal states have one URL. */
export function compactSearch(search: ProductsSearch): ProductsSearch {
  const next: ProductsSearch = { ...search }
  if (next.view === 'all') delete next.view
  if (!next.q) delete next.q
  if (!next.category) delete next.category
  if (!next.condition) delete next.condition
  if (!next.review) delete next.review
  if (next.page === 1) delete next.page
  if ((next.sort ?? DEFAULT_SORT) === DEFAULT_SORT && (next.dir ?? DEFAULT_DIRECTION) === DEFAULT_DIRECTION) {
    delete next.sort
    delete next.dir
  }
  for (const key of Object.keys(next) as (keyof ProductsSearch)[]) if (next[key] === undefined) delete next[key]
  return next
}

/** Changing a filter, the view, the search text or the sort goes back to page 1 (the old page may not exist any more). */
export function withFilters(search: ProductsSearch, change: Partial<ProductsSearch>): ProductsSearch {
  return compactSearch({ ...search, ...change, page: change.page })
}

export const withPage = (search: ProductsSearch, page: number): ProductsSearch => compactSearch({ ...search, page })

export function withSort(search: ProductsSearch, key: SortKey): ProductsSearch {
  const sort = search.sort ?? DEFAULT_SORT
  const dir = search.dir ?? DEFAULT_DIRECTION
  if (sort === key) return compactSearch({ ...search, sort: key, dir: dir === 'asc' ? 'desc' : 'asc', page: undefined })
  return compactSearch({ ...search, sort: key, dir: FIRST_DIRECTION[key], page: undefined })
}

export const hasActiveFilters = (search: ProductsSearch): boolean =>
  Boolean((search.view && search.view !== 'all') || search.q || search.category || search.condition || search.review)

export const clearFilters = (search: ProductsSearch): ProductsSearch => compactSearch({ sort: search.sort, dir: search.dir })

export const REVIEW_LABELS: Record<(typeof REVIEW_VALUES)[number], string> = { draft: 'Draft', needs_review: 'Needs review', approved: 'Approved' }

/** The "Sort by" choices (the table headers sort too, but narrow screens hide columns, and SKU has no column of its own). */
export const SORT_OPTIONS: { value: string; label: string; sort: SortKey; dir: 'asc' | 'desc' }[] = [
  { value: 'created:desc', label: 'Newest first', sort: 'created', dir: 'desc' },
  { value: 'created:asc', label: 'Oldest first', sort: 'created', dir: 'asc' },
  { value: 'updated:desc', label: 'Recently updated', sort: 'updated', dir: 'desc' },
  { value: 'sku:asc', label: 'SKU, A to Z', sort: 'sku', dir: 'asc' },
  { value: 'sku:desc', label: 'SKU, Z to A', sort: 'sku', dir: 'desc' },
  { value: 'title:asc', label: 'Title, A to Z', sort: 'title', dir: 'asc' },
  { value: 'title:desc', label: 'Title, Z to A', sort: 'title', dir: 'desc' },
  { value: 'price:desc', label: 'Price, high to low', sort: 'price', dir: 'desc' },
  { value: 'price:asc', label: 'Price, low to high', sort: 'price', dir: 'asc' },
  { value: 'stock:desc', label: 'Stock, most first', sort: 'stock', dir: 'desc' },
  { value: 'stock:asc', label: 'Stock, fewest first', sort: 'stock', dir: 'asc' },
]

export const sortValue = (search: ProductsSearch): string => `${search.sort ?? DEFAULT_SORT}:${search.dir ?? DEFAULT_DIRECTION}`

export function withSortValue(search: ProductsSearch, value: string): ProductsSearch {
  const option = SORT_OPTIONS.find((o) => o.value === value)
  return option ? compactSearch({ ...search, sort: option.sort, dir: option.dir, page: undefined }) : search
}

/** Number of filters in force (view excluded: tabs show it), for the narrow-screen "Filters (2)" button. */
export const activeFilterCount = (search: ProductsSearch): number => [search.category, search.condition, search.review].filter(Boolean).length
