import { useQuery, type QueryClient } from '@tanstack/react-query'
import { createContext, useCallback, useContext, type ReactNode } from 'react'
import type { AccountsApi } from '@/lib/accounts-api'
import type { AccountDto, AccountsOverviewDto, ProviderDto } from '@/server/account-dto'

// Reads of the Marketplace accounts section: plain TanStack Query, no optimistic writes (an account changes on screen only when the server says so).
export const ACCOUNTS_KEY = ['marketplace-accounts'] as const
export const providersKey = [...ACCOUNTS_KEY, 'providers'] as const
export const overviewKey = [...ACCOUNTS_KEY, 'overview'] as const

export type AccountsContextValue = {
  api: AccountsApi
  queryClient: QueryClient
  timeZone?: string | null
  /** Health-check polling interval (tests shorten it). */
  pollMs?: number
  /** Full navigation to the marketplace (`window.location.assign` in the browser; tests pass a spy). Only ever called with a validated http(s) URL. */
  navigate?: (url: string) => void
}
const Context = createContext<AccountsContextValue | null>(null)
export function AccountsProvider({ value, children }: { value: AccountsContextValue; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>
}
export function useAccountsContext(): AccountsContextValue {
  const value = useContext(Context)
  if (!value) throw new Error('AccountsProvider is missing')
  return value
}

export type Load<T> = { status: 'loading' | 'error' | 'ready'; data: T | undefined; error: unknown; /** The newest refresh failed; `data` is the older result. */ stale: boolean; refetch: () => unknown; fetching: boolean }
function load<T>(q: { status: string; data: T | undefined; error: unknown; isError: boolean; refetch: () => unknown; isFetching: boolean }): Load<T> {
  const has = q.data !== undefined
  return { status: has ? 'ready' : q.status === 'pending' ? 'loading' : q.status === 'error' ? 'error' : 'ready', data: q.data, error: q.error, stale: has && q.isError, refetch: q.refetch, fetching: q.isFetching }
}

export function useProvidersQuery(): Load<ProviderDto[]> {
  const { api, queryClient } = useAccountsContext()
  return load(useQuery({ queryKey: providersKey, queryFn: () => api.providers(), retry: false }, queryClient))
}
export function useAccountsOverview(): Load<AccountsOverviewDto> {
  const { api, queryClient } = useAccountsContext()
  return load(useQuery({ queryKey: overviewKey, queryFn: () => api.accounts(), retry: false }, queryClient))
}

/** Puts a server-confirmed account into the cached list (what the server just answered, never a guess). */
export function usePatchAccount(): (account: AccountDto) => void {
  const { queryClient } = useAccountsContext()
  return useCallback((account) => {
    queryClient.setQueryData<AccountsOverviewDto>(overviewKey, (old) => (old ? { ...old, accounts: old.accounts.map((a) => (a.id === account.id ? account : a)) } : old))
  }, [queryClient])
}
