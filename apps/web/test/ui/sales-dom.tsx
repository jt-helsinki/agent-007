// Render helpers of the Sales DOM tests: the screen (or any piece) inside the provider with a fake server layer and a fresh QueryClient.
import { QueryClient } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { vi } from 'vitest'
import { SalesScreen } from '../../src/components/screens/sales-view'
import { SalesProvider } from '../../src/hooks/use-sales'
import type { Breakpoint } from '../../src/hooks/use-breakpoint'
import { compactSalesSearch, withSalesFilters, type SalesSearch } from '../../src/lib/sales'
import type { SalesApi } from '../../src/lib/sales-api'
import { renderInRouter } from './dom'

export const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })

export async function renderWithSales(ui: ReactNode, api: SalesApi, { queryClient = newClient(), timeZone = 'UTC', pollMs = 15 }: { queryClient?: QueryClient; timeZone?: string; pollMs?: number } = {}) {
  const result = await renderInRouter(<SalesProvider value={{ api, queryClient, timeZone, pollMs }}>{ui}</SalesProvider>)
  return { ...result, queryClient }
}

/** The screen with its search state held locally, like the route holds it in the URL. */
function Harness({ initial, breakpoint, onSearch }: { initial: SalesSearch; breakpoint: Breakpoint; onSearch?: (s: SalesSearch) => void }) {
  const [search, setSearchState] = useState<SalesSearch>(initial)
  const setSearch = (s: SalesSearch) => { setSearchState(s); onSearch?.(s) }
  return <SalesScreen search={search} go={(next) => setSearch(compactSalesSearch(next))} change={(patch) => setSearch(withSalesFilters(search, patch))} breakpoint={breakpoint} />
}
export async function renderSales(api: SalesApi, { search = {}, breakpoint = 'lg', onSearch, ...options }: { search?: SalesSearch; breakpoint?: Breakpoint; onSearch?: (s: SalesSearch) => void; pollMs?: number } = {}) {
  void vi
  return renderWithSales(<Harness initial={search} breakpoint={breakpoint} onSearch={onSearch} />, api, options)
}
