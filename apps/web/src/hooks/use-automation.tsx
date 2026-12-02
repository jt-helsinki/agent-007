import { keepPreviousData, useQuery, type QueryClient } from '@tanstack/react-query'
import { createContext, useContext, type ReactNode } from 'react'
import type { z } from 'zod'
import type { AutomationApi } from '@/lib/automation-api'
import { STATUS_POLL_MS } from '@/lib/automation'
import type { AlertListDto, AutomationOverviewDto, CorrelationDto, FailedFileDto, JobDetailDto, JobListDto } from '@/server/automation-dto'
import type { listAlertsInput, listJobsInput } from '@/server/automation-schemas'
import { load, type Load } from './use-listings'
import { HEALTH_KEY, STATUS_KEY } from './use-operations'

// Reads of the automation screens: plain TanStack Query (no optimistic writes: a state changes only when the server says so). The status tab is read again every 30 s while the
// page is open and visible; lists are read on demand and after a write.
export const AUTOMATION_KEY = ['automation'] as const
export const overviewKey = [...AUTOMATION_KEY, 'overview'] as const
export const jobsKey = (input: unknown) => [...AUTOMATION_KEY, 'jobs', input] as const
export const jobKey = (jobId: string) => [...AUTOMATION_KEY, 'job', jobId] as const
export const correlationKey = (id: string) => [...AUTOMATION_KEY, 'correlation', id] as const
export const alertsKey = (input: unknown) => [...AUTOMATION_KEY, 'alerts', input] as const
export const failedFilesKey = [...AUTOMATION_KEY, 'failed-files'] as const

export type AutomationContextValue = { api: AutomationApi; queryClient: QueryClient; timeZone?: string | null; /** Status refresh interval (tests shorten it; false turns it off). */ pollMs?: number | false }
const Context = createContext<AutomationContextValue | null>(null)
export function AutomationProvider({ value, children }: { value: AutomationContextValue; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>
}
export function useAutomationContext(): AutomationContextValue {
  const value = useContext(Context)
  if (!value) throw new Error('AutomationProvider is missing')
  return value
}

/** After a write: every automation read, plus the app banner and the Settings status (they show the same worker facts), and the places the work touches. */
export function invalidateAfterAutomationWrite(queryClient: QueryClient): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: AUTOMATION_KEY }),
    queryClient.invalidateQueries({ queryKey: HEALTH_KEY }),
    queryClient.invalidateQueries({ queryKey: STATUS_KEY }),
  ])
}

export function useOverview(): Load<AutomationOverviewDto> {
  const { api, queryClient, pollMs = STATUS_POLL_MS } = useAutomationContext()
  return load(useQuery({ queryKey: overviewKey, queryFn: () => api.overview(), refetchInterval: pollMs, refetchIntervalInBackground: false, retry: false }, queryClient))
}
export function useJobs(input: z.input<typeof listJobsInput>, enabled = true): Load<JobListDto> {
  const { api, queryClient } = useAutomationContext()
  return load(useQuery({ queryKey: jobsKey(input), queryFn: () => api.jobs(input), enabled, placeholderData: keepPreviousData, retry: false }, queryClient))
}
export function useJob(jobId: string | null): Load<JobDetailDto> {
  const { api, queryClient } = useAutomationContext()
  return load(useQuery({ queryKey: jobKey(jobId ?? 'none'), queryFn: () => api.job(jobId!), enabled: jobId !== null, retry: false }, queryClient))
}
export function useCorrelation(correlationId: string | null): Load<CorrelationDto> {
  const { api, queryClient } = useAutomationContext()
  return load(useQuery({ queryKey: correlationKey(correlationId ?? 'none'), queryFn: () => api.correlation(correlationId!), enabled: correlationId !== null, retry: false }, queryClient))
}
export function useAlerts(input: z.input<typeof listAlertsInput>, enabled = true): Load<AlertListDto> {
  const { api, queryClient } = useAutomationContext()
  return load(useQuery({ queryKey: alertsKey(input), queryFn: () => api.alerts(input), enabled, placeholderData: keepPreviousData, retry: false }, queryClient))
}
export function useFailedFiles(enabled = true): Load<FailedFileDto[]> {
  const { api, queryClient } = useAutomationContext()
  return load(useQuery({ queryKey: failedFilesKey, queryFn: () => api.failedFiles(), enabled, retry: false }, queryClient))
}
