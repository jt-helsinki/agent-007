// Render helpers of the Listings DOM tests: the screen (or any piece) inside the provider with a fake server layer and a fresh QueryClient.
import { QueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { vi } from 'vitest'
import { ListingsScreen } from '../../src/components/screens/listings-view'
import { ListingsProvider } from '../../src/hooks/use-listings'
import type { Breakpoint } from '../../src/hooks/use-breakpoint'
import type { ListingsSearch } from '../../src/lib/listings'
import type { ListingsApi } from '../../src/lib/listings-api'
import type { ListingMatrixDto } from '../../src/server/listing-dto'
import { renderInRouter } from './dom'

export const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })

/** `matrix` answers the account probe (pageSize 1) and the page with the same data, like the server would. */
export const serve = (data: ListingMatrixDto) => async (input: { pageSize?: number }) => (input.pageSize === 1 ? { ...data, rows: data.rows.slice(0, 1) } : data)

export async function renderWithProvider(ui: ReactNode, api: ListingsApi, { queryClient = newClient(), timeZone = 'UTC', pollMs = 15 }: { queryClient?: QueryClient; timeZone?: string; pollMs?: number } = {}) {
  const result = await renderInRouter(<ListingsProvider value={{ api, queryClient, timeZone, pollMs }}>{ui}</ListingsProvider>)
  return { ...result, queryClient }
}

export async function renderScreen(api: ListingsApi, { search = {}, breakpoint = 'lg', go = vi.fn(), change = vi.fn() }: { search?: ListingsSearch; breakpoint?: Breakpoint; go?: ReturnType<typeof vi.fn>; change?: ReturnType<typeof vi.fn> } = {}) {
  const result = await renderWithProvider(<ListingsScreen search={search} go={go as never} change={change as never} breakpoint={breakpoint} />, api)
  return { ...result, go, change }
}
