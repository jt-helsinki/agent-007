import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'
import { ListingsScreen } from '@/components/screens/listings-view'
import { ListingsProvider } from '@/hooks/use-listings'
import { browserListingsApi } from '@/lib/listings-api.browser'
import { listingsSearchSchema, withListingFilters, type ListingsSearch } from '@/lib/listings'

const authed = getRouteApi('/_authed')

// Marketplace listings (docs/product-design.md section 4.4). Filters, view and page are in the URL; the server filters, sorts and pages.
export const Route = createFileRoute('/_authed/listings')({
  validateSearch: (raw: Record<string, unknown>): ListingsSearch => listingsSearchSchema.parse(raw),
  head: () => ({ meta: [{ title: 'Marketplace listings · Marketplace Manager' }] }),
  component: ListingsPage,
})

function ListingsPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { session } = Route.useRouteContext()
  const { workspace } = authed.useLoaderData()
  const value = useMemo(() => ({ api: browserListingsApi, queryClient: session.queryClient, timeZone: workspace.timezone }), [session.queryClient, workspace.timezone])
  const go = useCallback((next: ListingsSearch, replace = false) => void navigate({ search: next, replace }), [navigate])
  const change = useCallback((patch: Partial<ListingsSearch>, options?: { replace?: boolean }) => go(withListingFilters(search, patch), options?.replace), [go, search])
  return (
    <ListingsProvider value={value}>
      <ListingsScreen search={search} go={go} change={change} />
    </ListingsProvider>
  )
}
