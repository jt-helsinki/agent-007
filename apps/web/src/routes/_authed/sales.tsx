import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'
import { SalesScreen } from '@/components/screens/sales-view'
import { SalesProvider } from '@/hooks/use-sales'
import { browserSalesApi } from '@/lib/sales-api.browser'
import { salesSearchSchema, withSalesFilters, type SalesSearch } from '@/lib/sales'

const authed = getRouteApi('/_authed')

// Sales (docs/product-design.md section 4.6). Tab, filters, sort and page are in the URL; the server filters, sorts and pages.
export const Route = createFileRoute('/_authed/sales')({
  validateSearch: (raw: Record<string, unknown>): SalesSearch => salesSearchSchema.parse(raw),
  head: () => ({ meta: [{ title: 'Sales · Marketplace Manager' }] }),
  component: SalesPage,
})

function SalesPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { session } = Route.useRouteContext()
  const { workspace } = authed.useLoaderData()
  const value = useMemo(() => ({ api: browserSalesApi, queryClient: session.queryClient, timeZone: workspace.timezone }), [session.queryClient, workspace.timezone])
  const go = useCallback((next: SalesSearch, replace = false) => void navigate({ search: next, replace }), [navigate])
  const change = useCallback((patch: Partial<SalesSearch>, options?: { replace?: boolean }) => go(withSalesFilters(search, patch), options?.replace), [go, search])
  return (
    <SalesProvider value={value}>
      <SalesScreen search={search} go={go} change={change} />
    </SalesProvider>
  )
}
