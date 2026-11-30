import { useQuery, type QueryClient } from '@tanstack/react-query'
import type { HealthDto, OperationsStatusDto } from '@/server/operations-dto'

export const HEALTH_KEY = ['operations', 'health'] as const
export const STATUS_KEY = ['operations', 'status'] as const
const MINUTE = 60_000

/** The health check behind the app-wide banner: once a minute, quietly. A failed refresh keeps the last result and never raises an error of its own. */
export function useHealth(queryClient: QueryClient, getHealth: () => Promise<HealthDto>) {
  return useQuery({ queryKey: HEALTH_KEY, queryFn: getHealth, refetchInterval: MINUTE, refetchOnWindowFocus: true, retry: false }, queryClient)
}

/** The Settings screen's full status; refreshed every 30 s while the screen is open. */
export function useOperationsStatus(queryClient: QueryClient, getStatus: () => Promise<OperationsStatusDto>) {
  return useQuery({ queryKey: STATUS_KEY, queryFn: getStatus, refetchInterval: MINUTE / 2 }, queryClient)
}
