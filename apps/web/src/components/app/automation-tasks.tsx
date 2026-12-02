import { CheckCircle, XClose } from '@untitledui/icons'
import { Button } from '@/components/base/buttons/button'
import { formatCount, formatDateTime } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import { JOB_VIEWS } from '@marketplace/domain'
import { hasTaskFilters, type AutomationSearch } from '@/lib/automation'
import { JOB_TYPE_LABEL, jobDisplay, jobTypeLabel, reasonText } from '@/lib/automation-messages'
import type { Load } from '@/hooks/use-listings'
import type { JobDto, JobListDto } from '@/server/automation-dto'
import { SelectField } from './form-fields'
import { Pager } from './pager'
import { DisplayBadge } from './sales-badges'
import { EmptyState, ErrorState, Notice, TableSkeleton } from './states'

const VIEW_LABEL: Record<(typeof JOB_VIEWS)[number], string> = { attention: 'Needs a look', active: 'Waiting or running', finished: 'Finished', all: 'All tasks' }
const TYPE_OPTIONS = [{ value: '', label: 'All kinds' }, ...Object.entries(JOB_TYPE_LABEL).map(([value, label]) => ({ value, label }))]

/** The most useful time for a row: when it finished, else when it runs next. */
export function jobWhen(job: JobDto, timeZone?: string | null): string {
  if (job.finishedAt) return `Finished ${formatDateTime(job.finishedAt, undefined, timeZone)}`
  if (job.status === 'running' && job.startedAt) return `Started ${formatDateTime(job.startedAt, undefined, timeZone)}`
  return `${job.waitingSeconds !== null ? 'Due since' : 'Runs'} ${formatDateTime(job.runAt, undefined, timeZone)}`
}

const attempts = (j: JobDto) => (j.attempts > 0 ? `Attempt ${j.attempts} of ${j.maxAttempts}` : null)

function Reason({ job }: { job: JobDto }) {
  return job.errorCode ? <span className="text-sm text-tertiary">{reasonText(job.errorCode)}</span> : <span className="text-sm text-tertiary">None</span>
}

function JobCard({ job, timeZone, onOpen }: { job: JobDto; timeZone?: string | null; onOpen: (job: JobDto) => void }) {
  const d = jobDisplay(job)
  return (
    <li className="space-y-2 rounded-xl border border-secondary p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" color="link-color" className="min-h-6 text-left" data-job-open={job.id} onPress={() => onOpen(job)}>{jobTypeLabel(job.jobType)}</Button>
        <DisplayBadge d={d} />
      </div>
      {job.account && <p className="text-sm text-tertiary [overflow-wrap:anywhere]">{job.account.name}</p>}
      <p className="text-sm text-tertiary">{[attempts(job), jobWhen(job, timeZone)].filter(Boolean).join('. ')}</p>
      {job.errorCode && <p className="text-sm text-secondary">{reasonText(job.errorCode)}</p>}
    </li>
  )
}

/** Task history: a table from `md`, one card per task below. Opening a task shows its drawer. */
export function TasksList({ list, timeZone, narrow, onOpen }: { list: JobListDto; timeZone?: string | null; narrow: boolean; onOpen: (job: JobDto) => void }) {
  if (narrow) return <ul aria-label="Tasks" className="space-y-3 p-3">{list.items.map((j) => <JobCard key={j.id} job={j} timeZone={timeZone} onOpen={onOpen} />)}</ul>
  return (
    <div role="region" aria-label="Tasks" tabIndex={0} className="overflow-x-auto outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2">
      <table className="w-full min-w-[44rem] text-left text-sm">
        <caption className="sr-only">Tasks, newest change first</caption>
        <thead className="border-b border-secondary bg-secondary_subtle text-xs font-semibold text-quaternary">
          <tr>
            <th scope="col" className="px-4 py-2.5">Task</th>
            <th scope="col" className="px-4 py-2.5">Status</th>
            <th scope="col" className="px-4 py-2.5">Reason</th>
            <th scope="col" className="px-4 py-2.5">When</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-secondary">
          {list.items.map((j) => (
            <tr key={j.id} className="align-top">
              <td className="px-4 py-3">
                <Button size="sm" color="link-color" className="min-h-6 text-left" data-job-open={j.id} onPress={() => onOpen(j)}>{jobTypeLabel(j.jobType)}</Button>
                {j.account && <p className="text-xs text-tertiary [overflow-wrap:anywhere]">{j.account.name}</p>}
              </td>
              <td className="px-4 py-3"><div className="space-y-1"><DisplayBadge d={jobDisplay(j)} />{attempts(j) && <p className="text-xs text-tertiary">{attempts(j)}</p>}</div></td>
              <td className="max-w-xs px-4 py-3"><Reason job={j} /></td>
              <td className="px-4 py-3 text-tertiary">{jobWhen(j, timeZone)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The Tasks tab: filters (in the URL), the list with its four states, and the pager. */
export function TasksPanel({ list, search, change, go, timeZone, narrow, onOpen }: {
  list: Load<JobListDto>
  search: AutomationSearch
  change: (patch: Partial<AutomationSearch>) => void
  go: (next: AutomationSearch, replace?: boolean) => void
  timeZone?: string | null
  narrow: boolean
  onOpen: (job: JobDto) => void
}) {
  const view = search.view ?? 'attention'
  const filtered = hasTaskFilters(search)
  const body = () => {
    if (list.status === 'loading') return <TableSkeleton label="Loading tasks" rows={5} />
    if (list.status === 'error' || !list.data) return <div className="p-4"><ErrorState title="Could not load the tasks" message={publicMessage(list.error)} actions={<Button size="sm" color="secondary" onPress={() => void list.refetch()}>Try again</Button>} /></div>
    const data = list.data
    if (data.total === 0) {
      if (view === 'attention' && !filtered) return <EmptyState icon={CheckCircle} title="No task needs a look" actions={<Button size="md" color="secondary" onPress={() => change({ view: 'all' })}>Show all tasks</Button>}>No task has failed and none is waiting for a retry.</EmptyState>
      return <EmptyState title="No tasks match" actions={filtered ? <Button size="md" color="secondary" onPress={() => go({ tab: 'tasks' })}>Clear filters</Button> : <Button size="md" color="secondary" onPress={() => change({ view: 'all' })}>Show all tasks</Button>}>Nothing fits the current view and filters.</EmptyState>
    }
    if (data.items.length === 0) return <EmptyState title="No tasks on this page" actions={<Button size="md" color="secondary" onPress={() => go({ ...search, page: undefined })}>Go to the first page</Button>}>There are {formatCount(data.total)} tasks in this view.</EmptyState>
    return <TasksList list={data} timeZone={timeZone} narrow={narrow} onOpen={onOpen} />
  }
  return (
    <div className="space-y-4">
      <div role="search" aria-label="Task filters" className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <SelectField label="Show" className="sm:max-w-56" value={view} onChange={(e) => change({ view: e.target.value as (typeof JOB_VIEWS)[number] })} options={JOB_VIEWS.map((v) => ({ value: v, label: VIEW_LABEL[v] }))} />
        <SelectField label="Kind of task" className="sm:max-w-72" value={search.type ?? ''} onChange={(e) => change({ type: e.target.value || undefined })} options={TYPE_OPTIONS} />
        {filtered && <Button size="md" color="secondary" onPress={() => go({ tab: 'tasks', view: search.view })}>Clear filters</Button>}
      </div>
      {search.corr && (
        <Notice role="status" title="Showing one chain of work">
          Only tasks linked by the reference <code className="rounded-sm bg-secondary px-1 text-xs [overflow-wrap:anywhere]">{search.corr}</code>.{' '}
          <Button size="sm" color="link-color" className="min-h-6" iconLeading={XClose} onPress={() => change({ corr: undefined })}>Show all tasks again</Button>
        </Notice>
      )}
      {list.stale && <Notice tone="warning" role="status" title="Showing older results">The latest refresh failed ({publicMessage(list.error)}). <Button size="sm" color="link-color" className="min-h-6" onPress={() => void list.refetch()}>Try again</Button></Notice>}
      <section aria-label="Task results" aria-busy={list.status === 'loading' || list.fetching} className={narrow ? '' : 'overflow-hidden rounded-xl border border-secondary'}>{body()}</section>
      {list.data && <Pager page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} pageCount={Math.max(1, Math.ceil(list.data.total / list.data.pageSize))} onPage={(p) => go({ ...search, page: p })} noun="Tasks" />}
    </div>
  )
}
