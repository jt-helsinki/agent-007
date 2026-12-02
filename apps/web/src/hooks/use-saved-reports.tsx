import { useQuery, type QueryClient } from '@tanstack/react-query'
import { useRef } from 'react'
import { isOpenRun } from '@/lib/saved-reports'
import type { SavedReportListDto, SavedReportRunDto } from '@/server/saved-report-dto'
import { useReportsContext } from './use-reports'
import { load, type Load } from './use-listings'

// Reads of the saved-report panel (task RPT04): plain TanStack Query (the server returns the full, authorised list; nothing is recomputed here). While any run is being prepared the
// list (or the history) is read again at an interval, at most POLL_MAX times in a row; then the owner reloads by hand, so a stuck run never means endless polling. A failed refresh
// keeps the older data (`Load.stale`) and the screen says so.
export const SAVED_KEY = ['reports', 'saved'] as const
export const savedRunsKey = (id: string) => [...SAVED_KEY, 'runs', id] as const
const POLL_MS = 4000
const POLL_MAX = 60

function usePoll(): (open: boolean, updates: number) => number | false {
  const { pollMs = POLL_MS } = useReportsContext()
  const since = useRef<number | null>(null)
  return (open, updates) => {
    if (!open) { since.current = null; return false }
    if (since.current === null || updates < since.current) since.current = updates
    return updates - since.current >= POLL_MAX ? false : pollMs
  }
}

/** The list. `enabled` is false when the screen has no saved-report API. */
export function useSavedReports(): Load<SavedReportListDto> & { enabled: boolean } {
  const { saved, queryClient } = useReportsContext()
  const poll = usePoll()
  const q = useQuery({
    queryKey: SAVED_KEY, enabled: saved !== undefined, queryFn: () => saved!.list(), retry: false,
    refetchInterval: (query) => poll((query.state.data?.reports ?? []).some((r) => isOpenRun(r.lastRun)), query.state.dataUpdateCount), refetchIntervalInBackground: false,
  }, queryClient)
  return { ...load(q), enabled: saved !== undefined }
}

export function useSavedReportRuns(id: string): Load<{ runs: SavedReportRunDto[] }> {
  const { saved, queryClient } = useReportsContext()
  const poll = usePoll()
  return load(useQuery({
    queryKey: savedRunsKey(id), enabled: saved !== undefined, queryFn: () => saved!.runs(id), retry: false,
    refetchInterval: (query) => poll((query.state.data?.runs ?? []).some(isOpenRun), query.state.dataUpdateCount), refetchIntervalInBackground: false,
  }, queryClient))
}

/** After any write: the list and every history are stale. */
export const invalidateSaved = (queryClient: QueryClient) => queryClient.invalidateQueries({ queryKey: SAVED_KEY })
