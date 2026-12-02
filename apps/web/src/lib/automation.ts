// Pure helpers of the automation centre (task OPS01): URL search state and the inputs of the list calls. No React and no server calls.
import { JOB_VIEWS } from '@marketplace/domain'
import { z } from 'zod'
import type { listAlertsInput, listJobsInput } from '@/server/automation-schemas'

export const AUTOMATION_TABS = ['status', 'tasks', 'alerts'] as const
export const ALERT_VIEWS = ['attention', 'all'] as const
export const AUTOMATION_PAGE_SIZE = 25
export const STATUS_POLL_MS = 30_000

const asText = (value: unknown) => (typeof value === 'number' ? String(value) : value)
const pageNumber = z.preprocess(asText, z.coerce.number().int().min(1).max(100_000)).optional().catch(undefined)

export const automationSearchSchema = z.object({
  tab: z.enum(AUTOMATION_TABS).optional().catch(undefined),
  /** Tasks tab: which tasks to list (default: the ones that need a look). */
  view: z.enum(JOB_VIEWS).optional().catch(undefined),
  type: z.preprocess(asText, z.string().regex(/^[a-z][a-z_]{0,30}\.[a-z][a-z_]{0,40}$/)).optional().catch(undefined),
  account: z.preprocess(asText, z.uuid()).optional().catch(undefined),
  /** Show only what one correlation id links. */
  corr: z.preprocess(asText, z.string().regex(/^[A-Za-z0-9._:/-]{1,100}$/)).optional().catch(undefined),
  page: pageNumber,
  /** Alerts tab: which alerts to list (default: the ones that need a look). */
  aview: z.enum(ALERT_VIEWS).optional().catch(undefined),
  apage: pageNumber,
})
export type AutomationSearch = z.infer<typeof automationSearchSchema>

export function compactAutomationSearch(search: AutomationSearch): AutomationSearch {
  const next: AutomationSearch = { ...search }
  if (next.tab === 'status') delete next.tab
  if (next.view === 'attention') delete next.view
  if (next.aview === 'attention') delete next.aview
  if (next.page === 1) delete next.page
  if (next.apage === 1) delete next.apage
  for (const key of Object.keys(next) as (keyof AutomationSearch)[]) if (next[key] === undefined || next[key] === '') delete next[key]
  return next
}
/** A filter change goes back to page one. */
export const withTaskFilters = (search: AutomationSearch, change: Partial<AutomationSearch>): AutomationSearch => compactAutomationSearch({ ...search, ...change, page: change.page })
export const hasTaskFilters = (search: AutomationSearch): boolean => search.type !== undefined || search.account !== undefined || search.corr !== undefined

export function searchToJobsInput(search: AutomationSearch): z.input<typeof listJobsInput> {
  return {
    view: search.view ?? 'attention',
    ...(search.type !== undefined ? { jobType: search.type } : {}),
    ...(search.account !== undefined ? { accountId: search.account } : {}),
    ...(search.corr !== undefined ? { correlationId: search.corr } : {}),
    page: search.page ?? 1,
    pageSize: AUTOMATION_PAGE_SIZE,
  }
}
export function searchToAlertsInput(search: AutomationSearch): z.input<typeof listAlertsInput> {
  return { view: search.aview ?? 'attention', page: search.apage ?? 1, pageSize: AUTOMATION_PAGE_SIZE }
}

/** "in 5 minutes" / "5 minutes ago" from a signed number of seconds (positive = in the future). */
export function relativeSeconds(seconds: number): string {
  const abs = Math.abs(seconds)
  const unit = abs < 60 ? [Math.max(0, Math.floor(abs)), 'second'] : abs < 3600 ? [Math.floor(abs / 60), 'minute'] : abs < 86_400 ? [Math.floor(abs / 3600), 'hour'] : [Math.floor(abs / 86_400), 'day']
  const text = `${unit[0]} ${unit[1]}${unit[0] === 1 ? '' : 's'}`
  return abs < 5 ? 'now' : seconds > 0 ? `in ${text}` : `${text} ago`
}
