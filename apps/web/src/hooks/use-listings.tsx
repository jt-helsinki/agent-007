import { keepPreviousData, useQuery, type QueryClient } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useRef, type ReactNode } from 'react'
import type { ListingsApi } from '@/lib/listings-api'
import { BATCH_POLL_MAX, BATCH_POLL_MAX_FAILURES, BATCH_POLL_MS, LIST_REFRESH_MAX, LIST_REFRESH_MS, hasOpenIntent } from '@/lib/listings'
import type { BatchResultsDto, ChannelDto, ListingMatrixDto, FlatListingsDto, RevisionSnapshotDto } from '@/server/listing-dto'
import type { flatListingsInput, listingMatrixInput } from '@/server/listing-schemas'
import type { z } from 'zod'

// Reads of the Listings screens: plain TanStack Query (no optimistic writes: a cell changes only when the server says so).
// Every mutation invalidates LISTINGS_KEY, which covers the matrix, the flat list, the account list, a channel, and the product tab.
export const LISTINGS_KEY = ['listings'] as const
export const matrixKey = (input: unknown) => [...LISTINGS_KEY, 'matrix', input] as const
export const flatKey = (input: unknown) => [...LISTINGS_KEY, 'flat', input] as const
export const accountsKey = [...LISTINGS_KEY, 'accounts'] as const
export const channelKey = (listingId: string) => [...LISTINGS_KEY, 'channel', listingId] as const
export const revisionKey = (revisionId: string) => [...LISTINGS_KEY, 'revision', revisionId] as const
export const batchKey = (batchId: string) => [...LISTINGS_KEY, 'batch', batchId] as const
export const productListingsKey = (productId: string, sku: string) => [...LISTINGS_KEY, 'product', productId, sku] as const

export type ListingsContextValue = { api: ListingsApi; queryClient: QueryClient; timeZone?: string | null; /** Batch polling interval (tests shorten it). */ pollMs?: number }
const Context = createContext<ListingsContextValue | null>(null)
export function ListingsProvider({ value, children }: { value: ListingsContextValue; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>
}
export function useListingsContext(): ListingsContextValue {
  const value = useContext(Context)
  if (!value) throw new Error('ListingsProvider is missing')
  return value
}

export type Load<T> = { status: 'loading' | 'error' | 'ready'; data: T | undefined; error: unknown; /** The newest refresh failed; `data` is the older result. */ stale: boolean; refetch: () => unknown; fetching: boolean }
export function load<T>(q: { status: string; data: T | undefined; error: unknown; isError: boolean; refetch: () => unknown; isFetching: boolean }): Load<T> {
  const has = q.data !== undefined
  return { status: has ? 'ready' : q.status === 'pending' ? 'loading' : q.status === 'error' ? 'error' : 'ready', data: q.data, error: q.error, stale: has && q.isError, refetch: q.refetch, fetching: q.isFetching }
}

/**
 * A cell that shows a queued, running or uncertain operation must not stay that way because nobody was watching: while any cell is open the
 * list is read again at an interval, at most LIST_REFRESH_MAX times in a row (then the owner reloads by hand). Returns the `refetchInterval` value.
 */
export function useOpenIntentRefresh(): (open: boolean, updates: number) => number | false {
  const { pollMs = LIST_REFRESH_MS } = useListingsContext()
  // The update count of the query when the current run of "something is open" began; asking again for the same state changes nothing.
  const since = useRef<number | null>(null)
  return useCallback((open: boolean, updates: number) => {
    if (!open) { since.current = null; return false }
    if (since.current === null || updates < since.current) since.current = updates
    return updates - since.current >= LIST_REFRESH_MAX ? false : pollMs
  }, [pollMs])
}

export function useMatrixQuery(input: z.input<typeof listingMatrixInput>, enabled = true): Load<ListingMatrixDto> {
  const { api, queryClient } = useListingsContext()
  const refresh = useOpenIntentRefresh()
  return load(useQuery({ queryKey: matrixKey(input), queryFn: () => api.matrix(input), enabled, placeholderData: keepPreviousData, retry: false, refetchInterval: (query) => refresh(hasOpenIntent(query.state.data?.rows.flatMap((r) => r.cells) ?? []), query.state.dataUpdateCount), refetchIntervalInBackground: false }, queryClient))
}
export function useFlatQuery(input: z.input<typeof flatListingsInput>, enabled = true): Load<FlatListingsDto> {
  const { api, queryClient } = useListingsContext()
  const refresh = useOpenIntentRefresh()
  return load(useQuery({ queryKey: flatKey(input), queryFn: () => api.flat(input), enabled, placeholderData: keepPreviousData, retry: false, refetchInterval: (query) => refresh(hasOpenIntent(query.state.data?.items.map((i) => i.cell) ?? []), query.state.dataUpdateCount), refetchIntervalInBackground: false }, queryClient))
}
/** Every enabled account (unfiltered, one product): the filter choices and the "flat list suggested" flag. */
export function useAccountsQuery(): Load<ListingMatrixDto> {
  const { api, queryClient } = useListingsContext()
  return load(useQuery({ queryKey: accountsKey, queryFn: () => api.matrix({ pageSize: 1 }), retry: false }, queryClient))
}
export function useChannelQuery(listingId: string): Load<ChannelDto> {
  const { api, queryClient } = useListingsContext()
  return load(useQuery({ queryKey: channelKey(listingId), queryFn: () => api.channel(listingId), retry: false }, queryClient))
}
export function useRevisionQuery(revisionId: string | null): Load<RevisionSnapshotDto> {
  const { api, queryClient } = useListingsContext()
  return load(useQuery({ queryKey: revisionKey(revisionId ?? 'none'), queryFn: () => api.revision(revisionId!), enabled: revisionId !== null, retry: false }, queryClient))
}

/** Polls one batch until every intent is settled (`done`), at a bounded interval, at most BATCH_POLL_MAX times, and gives up after BATCH_POLL_MAX_FAILURES failures IN A ROW (a success starts the count again); it stops when the component unmounts. */
export function useBatchResults(batchId: string | null): Load<BatchResultsDto> & { gaveUp: boolean } {
  const { api, queryClient, pollMs = BATCH_POLL_MS } = useListingsContext()
  // TanStack resets its own failure count at the start of every fetch, so the failures IN A ROW are counted here (a success resets them).
  const failures = useRef({ batchId, count: 0 })
  if (failures.current.batchId !== batchId) failures.current = { batchId, count: 0 }
  const q = useQuery({
    queryKey: batchKey(batchId ?? 'none'),
    queryFn: async () => {
      try {
        const answer = await api.batch(batchId!)
        failures.current.count = 0
        return answer
      } catch (error) {
        failures.current.count += 1
        throw error
      }
    },
    enabled: batchId !== null,
    retry: false,
    refetchInterval: (query) => (query.state.data?.done || query.state.dataUpdateCount >= BATCH_POLL_MAX || failures.current.count >= BATCH_POLL_MAX_FAILURES ? false : pollMs),
    refetchIntervalInBackground: false,
    gcTime: 0,
  }, queryClient)
  const state = batchId ? queryClient.getQueryState(batchKey(batchId)) : undefined
  const gaveUp = Boolean(state) && !q.data?.done && ((state?.dataUpdateCount ?? 0) >= BATCH_POLL_MAX || failures.current.count >= BATCH_POLL_MAX_FAILURES)
  return { ...load(q), gaveUp }
}
