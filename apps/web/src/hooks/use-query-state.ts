import type { QueryClient, QueryKey, QueryState } from '@tanstack/query-core'
import { useCallback, useSyncExternalStore } from 'react'

/** Subscribes to ONE query of the session's QueryClient: status, fetch status, the error and the last data (stale data stays while a refetch fails). */
export function useQueryState<T>(queryClient: QueryClient, key: QueryKey): QueryState<T> | undefined {
  const subscribe = useCallback((onChange: () => void) => queryClient.getQueryCache().subscribe(onChange), [queryClient])
  const snapshot = useCallback(() => queryClient.getQueryState<T>(key), [queryClient, key])
  return useSyncExternalStore(subscribe, snapshot, () => undefined)
}
