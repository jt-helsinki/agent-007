import { keepPreviousData, useQuery, type QueryClient } from '@tanstack/react-query'
import { createContext, useContext, useRef, type ReactNode } from 'react'
import { isOpenIntentStatus } from '@marketplace/domain'
import type { SalesApi, SalesAccountChoice } from '@/lib/sales-api'
import { CONFLICT_COUNT_STALE_MS, REMOVAL_POLL_MAX, REMOVAL_POLL_MAX_FAILURES, REMOVAL_POLL_MS } from '@/lib/sales'
import type { ConflictDetailDto, ConflictListDto, SaleDetailDto, SalesListDto } from '@/server/sales-dto'
import type { listConflictsInput, listSalesInput } from '@/server/sales-schemas'
import type { z } from 'zod'
import { load, type Load } from './use-listings'

// Reads of the Sales screens: plain TanStack Query (no optimistic writes: a figure or a state changes only when the server says so).
// Every write invalidates SALES_KEY (list, detail, conflicts, counts) and, when stock or listings moved, the product and listing queries too.
export const SALES_KEY = ['sales'] as const
export const salesListKey = (input: unknown) => [...SALES_KEY, 'list', input] as const
export const saleDetailKey = (orderLineId: string) => [...SALES_KEY, 'detail', orderLineId] as const
export const conflictsKey = (input: unknown) => [...SALES_KEY, 'conflicts', input] as const
export const conflictKey = (conflictId: string) => [...SALES_KEY, 'conflict', conflictId] as const
export const openConflictCountKey = [...SALES_KEY, 'open-conflict-count'] as const
export const salesAccountsKey = [...SALES_KEY, 'accounts'] as const

export type SalesContextValue = { api: SalesApi; queryClient: QueryClient; timeZone?: string | null; /** Removal polling interval (tests shorten it). */ pollMs?: number }
const Context = createContext<SalesContextValue | null>(null)
export function SalesProvider({ value, children }: { value: SalesContextValue; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>
}
export function useSalesContext(): SalesContextValue {
  const value = useContext(Context)
  if (!value) throw new Error('SalesProvider is missing')
  return value
}

/** After a write: the sale list, details and conflicts, plus what a sale touches elsewhere (product stock and status, listing states). */
export function invalidateAfterSalesWrite(queryClient: QueryClient): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: SALES_KEY }),
    queryClient.invalidateQueries({ queryKey: ['products'] }),
    queryClient.invalidateQueries({ queryKey: ['listings'] }),
  ])
}

export function useSalesList(input: z.input<typeof listSalesInput>): Load<SalesListDto> {
  const { api, queryClient } = useSalesContext()
  return load(useQuery({ queryKey: salesListKey(input), queryFn: () => api.list(input), placeholderData: keepPreviousData, retry: false }, queryClient))
}
export function useConflictsList(input: z.input<typeof listConflictsInput>, enabled = true): Load<ConflictListDto> {
  const { api, queryClient } = useSalesContext()
  return load(useQuery({ queryKey: conflictsKey(input), queryFn: () => api.conflicts(input), enabled, placeholderData: keepPreviousData, retry: false }, queryClient))
}
/** The number on the Conflicts tab: one cheap read of the open list's total, not polled (it is read again after a write and when the owner returns to the page). */
export function useOpenConflictCount(): Load<number> {
  const { api, queryClient } = useSalesContext()
  return load(useQuery({ queryKey: openConflictCountKey, queryFn: async () => (await api.conflicts({ status: 'open', page: 1, pageSize: 1 })).total, staleTime: CONFLICT_COUNT_STALE_MS, retry: false }, queryClient))
}
export function useSalesAccounts(): Load<SalesAccountChoice[]> {
  const { api, queryClient } = useSalesContext()
  return load(useQuery({ queryKey: salesAccountsKey, queryFn: () => api.accounts(), staleTime: CONFLICT_COUNT_STALE_MS, retry: false }, queryClient))
}
export function useConflict(conflictId: string | null): Load<ConflictDetailDto> {
  const { api, queryClient } = useSalesContext()
  return load(useQuery({ queryKey: conflictKey(conflictId ?? 'none'), queryFn: () => api.conflict(conflictId!), enabled: conflictId !== null, retry: false }, queryClient))
}

export const hasRemovalInFlight = (detail: SaleDetailDto | undefined): boolean =>
  detail !== undefined && (detail.sale.syncState === 'in_progress' || detail.removals.some((r) => r.intents.some((i) => isOpenIntentStatus(i.status))))

/**
 * One sale's detail. While a removal on another marketplace is in flight it is read again at a bounded interval: at most REMOVAL_POLL_MAX times in a row, and it
 * gives up after REMOVAL_POLL_MAX_FAILURES failures IN A ROW (a success starts the count again); polling stops when the drawer unmounts and while the tab is hidden.
 */
export function useSaleDetail(orderLineId: string | null): Load<SaleDetailDto> & { gaveUp: boolean } {
  const { api, queryClient, pollMs = REMOVAL_POLL_MS } = useSalesContext()
  const failures = useRef({ id: orderLineId, count: 0 })
  if (failures.current.id !== orderLineId) failures.current = { id: orderLineId, count: 0 }
  // The update count when the current run of "something is in flight" began, so a cached detail opened again starts a fresh bounded run.
  const since = useRef<number | null>(null)
  const q = useQuery({
    queryKey: saleDetailKey(orderLineId ?? 'none'),
    queryFn: async () => {
      try {
        const answer = await api.detail(orderLineId!)
        failures.current.count = 0
        return answer
      } catch (error) {
        failures.current.count += 1
        throw error
      }
    },
    enabled: orderLineId !== null,
    retry: false,
    refetchInterval: (query) => {
      if (!hasRemovalInFlight(query.state.data)) { since.current = null; return false }
      since.current ??= query.state.dataUpdateCount
      return query.state.dataUpdateCount - since.current >= REMOVAL_POLL_MAX || failures.current.count >= REMOVAL_POLL_MAX_FAILURES ? false : pollMs
    },
    refetchIntervalInBackground: false,
  }, queryClient)
  const gaveUp = hasRemovalInFlight(q.data) && (failures.current.count >= REMOVAL_POLL_MAX_FAILURES || (since.current !== null && (queryClient.getQueryState(saleDetailKey(orderLineId ?? 'none'))?.dataUpdateCount ?? 0) - since.current >= REMOVAL_POLL_MAX))
  return { ...load(q), gaveUp }
}
