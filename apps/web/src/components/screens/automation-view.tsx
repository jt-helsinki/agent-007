import { RefreshCw01 } from '@untitledui/icons'
import { useCallback, useRef, useState } from 'react'
import { Tabs } from '@/components/application/tabs/tabs'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { AlertsPanel } from '@/components/app/automation-alerts'
import { AutomationStatus } from '@/components/app/automation-status'
import { TasksPanel } from '@/components/app/automation-tasks'
import { JobDrawer } from '@/components/app/job-drawer'
import { ErrorState, Notice, PageHeader, Skeleton } from '@/components/app/states'
import { atLeast, useBreakpoint, type Breakpoint } from '@/hooks/use-breakpoint'
import { invalidateAfterAutomationWrite, useAlerts, useAutomationContext, useFailedFiles, useJobs, useOverview } from '@/hooks/use-automation'
import { compactAutomationSearch, searchToAlertsInput, searchToJobsInput, withTaskFilters, type AutomationSearch } from '@/lib/automation'
import { jobTypeLabel } from '@/lib/automation-messages'
import { formatCount } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import { restoreFocus } from '@/lib/sales'

const TABS = [{ id: 'status', label: 'Status' }, { id: 'tasks', label: 'Tasks' }, { id: 'alerts', label: 'Alerts' }] as const

/**
 * The Automation centre (docs/product-design.md section 4.9): the status of the background work, the history of tasks with their failure reasons and a safe retry,
 * correlation references, and the delivery of alerts. Everything is read from the database; nothing here contacts a marketplace or Telegram. Writes are explicit,
 * audited on the server and idempotent.
 */
export function AutomationScreen({ search, go, breakpoint }: { search: AutomationSearch; go: (next: AutomationSearch, replace?: boolean) => void; breakpoint?: Breakpoint }) {
  const { timeZone, queryClient } = useAutomationContext()
  const measured = useBreakpoint()
  const narrow = !atLeast(breakpoint ?? measured, 'md')
  const tab = search.tab ?? 'status'
  const overview = useOverview()
  const jobs = useJobs(searchToJobsInput(search), tab === 'tasks')
  const alerts = useAlerts(searchToAlertsInput(search), tab === 'alerts')
  const files = useFailedFiles(tab === 'alerts')
  const [drawer, setDrawer] = useState<{ id: string; label: string } | null>(null)
  const returnTo = useRef<string | null>(null)
  const change = useCallback((patch: Partial<AutomationSearch>) => go(withTaskFilters(search, patch), true), [go, search])
  const mainTitle = () => document.querySelector<HTMLElement>('main [data-page-title]')
  const closeDrawer = useCallback(() => { setDrawer(null); restoreFocus(returnTo.current, mainTitle) }, [])
  const attentionCount = (overview.data?.attention ?? []).filter((a) => a.severity !== 'info').length + (overview.data?.health.reasons.length ?? 0)

  const status = () => {
    if (overview.status === 'loading') return <div role="status" aria-label="Loading status" className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 w-full" />)}</div>
    if (overview.status === 'error' || !overview.data) return <ErrorState title="Could not load the status" message={publicMessage(overview.error)} actions={<Button size="sm" color="secondary" onPress={() => void overview.refetch()}>Try again</Button>} />
    return (
      <div className="space-y-6">
        {overview.stale && <Notice tone="warning" role="status" title="Showing the last known status">The latest refresh failed ({publicMessage(overview.error)}). <Button size="sm" color="link-color" className="min-h-6" onPress={() => void overview.refetch()}>Try again</Button></Notice>}
        <AutomationStatus data={overview.data} timeZone={timeZone} onOpenTasks={() => go({ tab: 'tasks' })} onOpenAlerts={() => go({ tab: 'alerts' })} />
      </div>
    )
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Automation"
        description="What the background worker is doing: tasks, failures, retries, syncing and the alerts sent to you."
        actions={<Button size="md" color="secondary" iconLeading={RefreshCw01} data-refresh onPress={() => void invalidateAfterAutomationWrite(queryClient)}>Refresh</Button>}
      />
      <Tabs selectedKey={tab} onSelectionChange={(key) => go(compactAutomationSearch({ ...search, tab: key as AutomationSearch['tab'] }), true)} keyboardActivation="automatic">
        <Tabs.List type="underline" size="md" aria-label="Automation sections" items={[...TABS]} dependencies={[attentionCount]} className="mb-5">
          {(t) => (
            <Tabs.Item id={t.id}>
              {t.label}
              {t.id === 'status' && attentionCount > 0 && <Badge type="pill-color" size="sm" color="warning" className="ml-1.5">{formatCount(attentionCount)}<span className="sr-only"> need attention</span></Badge>}
            </Tabs.Item>
          )}
        </Tabs.List>
        <Tabs.Panel id="status">{status()}</Tabs.Panel>
        <Tabs.Panel id="tasks">
          <TasksPanel
            list={jobs}
            search={search}
            change={change}
            go={go}
            timeZone={timeZone}
            narrow={narrow}
            onOpen={(job) => { returnTo.current = `[data-job-open="${job.id}"]`; setDrawer({ id: job.id, label: jobTypeLabel(job.jobType) }) }}
          />
        </Tabs.Panel>
        <Tabs.Panel id="alerts"><AlertsPanel list={alerts} files={files} search={search} change={change} go={go} timeZone={timeZone} /></Tabs.Panel>
      </Tabs>
      {drawer && <JobDrawer jobId={drawer.id} label={drawer.label} timeZone={timeZone} onClose={closeDrawer} onFilterByReference={(corr) => { returnTo.current = null; setDrawer(null); go(withTaskFilters(search, { tab: 'tasks', corr, view: 'all' })) }} />}
    </div>
  )
}
