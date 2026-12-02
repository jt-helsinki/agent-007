import { Bookmark, Clock, PauseCircle, PlayCircle } from '@untitledui/icons'
import { useState } from 'react'
import { RELATIVE_PERIOD_LABEL, type MetricId } from '@marketplace/domain'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { invalidateSaved, useSavedReports } from '@/hooks/use-saved-reports'
import { useReportsContext } from '@/hooks/use-reports'
import { errorCode } from '@/lib/messages'
import { formatDate, formatDateTime } from '@/lib/format'
import { formatShort, isTransientError, savedReportErrorText } from '@/lib/saved-report-messages'
import { filterSummary, runView, savedToSearch } from '@/lib/saved-reports'
import type { ReportSearch } from '@/lib/reports'
import type { SavedReportDto } from '@/server/saved-report-dto'
import { ConfirmDialog } from './confirm-dialog'
import { SaveReportDialog } from './save-report-dialog'
import { SavedReportHistory } from './saved-report-history'
import { ErrorState, Notice, Skeleton } from './states'

const day = (local: string) => formatDate(`${local}T00:00:00Z`, undefined, 'UTC')
type Dialog = { kind: 'save' } | { kind: 'edit'; id: string } | { kind: 'history'; id: string } | { kind: 'delete'; id: string }
type Feedback = { tone: 'ok'; text: string } | { tone: 'error'; text: string; retry?: () => void }

/**
 * Saved reports of the Reports screen (task RPT04): the list with each report's period, filters, schedule state and newest run, and the actions Open, Run now, History, Edit, Pause or
 * resume the schedule, Delete, plus Save this report. Every failure ends visibly: a sentence, and Try again where repeating can help. A schedule the scheduler switched off says why. A
 * failed refresh keeps the last list and says so. Nothing here computes a figure; files are only ever downloaded through the authorised link of a run.
 */
export function SavedReportsPanel({ search, today, metricIds, go }: { search: ReportSearch; today: string; metricIds: readonly MetricId[]; go: (next: ReportSearch) => void }) {
  const { saved, queryClient } = useReportsContext()
  const list = useSavedReports()
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | undefined>()
  if (!saved) return null
  const reports = list.data?.reports ?? []
  const target = dialog && dialog.kind !== 'save' ? reports.find((r) => r.id === dialog.id) : undefined

  const fail = (error: unknown, retry?: () => void) => setFeedback({ tone: 'error', text: savedReportErrorText(error), ...(retry && isTransientError(error) ? { retry } : {}) })

  async function runNow(report: SavedReportDto) {
    if (busyId) return
    setBusyId(report.id)
    setFeedback(null)
    try {
      await saved!.run(report.id)
      await invalidateSaved(queryClient)
      setFeedback({ tone: 'ok', text: `Preparing “${report.name}”. It appears under Last run when the file is ready.` })
    } catch (error) {
      if (errorCode(error) === 'not_found') await invalidateSaved(queryClient)
      fail(error, () => void runNow(report))
    } finally {
      setBusyId(null)
    }
  }

  async function toggleSchedule(report: SavedReportDto) {
    if (busyId) return
    setBusyId(report.id)
    setFeedback(null)
    const turnOn = report.scheduleStatus !== 'on'
    try {
      const result = await saved!.update({ id: report.id, version: report.version, enabled: turnOn })
      await invalidateSaved(queryClient)
      if (result.ok) setFeedback({ tone: 'ok', text: turnOn ? `The schedule of “${report.name}” is on. ${result.report.nextRunAt ? `Next run ${formatDateTime(result.report.nextRunAt, undefined, result.report.schedule?.timezone)}.` : ''}` : `The schedule of “${report.name}” is paused.` })
      else setFeedback({ tone: 'error', text: `“${report.name}” was changed elsewhere. The list was reloaded; check it and try again.` })
    } catch (error) {
      if (errorCode(error) === 'not_found') await invalidateSaved(queryClient)
      fail(error, () => void toggleSchedule(report))
    } finally {
      setBusyId(null)
    }
  }

  async function confirmDelete(report: SavedReportDto) {
    if (busyId) return
    setBusyId(report.id)
    setDeleteError(undefined)
    try {
      await saved!.remove(report.id)
      await invalidateSaved(queryClient)
      setDialog(null)
      setFeedback({ tone: 'ok', text: `Deleted “${report.name}”. Files it already prepared stay available until they expire.` })
    } catch (error) {
      if (errorCode(error) === 'not_found') { await invalidateSaved(queryClient); setDialog(null) }
      setDeleteError(`${savedReportErrorText(error)}${isTransientError(error) ? ' Press Delete again to retry.' : ''}`)
    } finally {
      setBusyId(null)
    }
  }

  function open(report: SavedReportDto) {
    const next = savedToSearch(report)
    if (!next) {
      const why = !report.readable ? 'its saved filters could not be read' : report.problem ? `its filters no longer work: ${report.problemMessage}` : 'it filters several accounts, which this screen shows one at a time'
      setFeedback({ tone: 'error', text: `“${report.name}” cannot be shown here because ${why}. Edit it, or use Run now to prepare its file.` })
      return
    }
    setFeedback(null)
    go({ ...next, ...(search.tab ? { tab: search.tab } : {}) })
  }

  return (
    <section aria-labelledby="saved-reports-title" className="space-y-3 rounded-xl border border-secondary p-4" data-saved-reports>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id="saved-reports-title" className="text-md font-semibold text-primary">Saved reports</h2>
          <p className="text-sm text-tertiary">Keep filters under a name, prepare the file with one press, or have it prepared on a schedule.</p>
        </div>
        <Button size="md" color="secondary" iconLeading={Bookmark} onPress={() => { setFeedback(null); setDialog({ kind: 'save' }) }}>Save this report</Button>
      </div>

      {feedback?.tone === 'ok' && <p role="status" className="rounded-lg bg-secondary px-3 py-2 text-sm text-secondary">{feedback.text}</p>}
      {feedback?.tone === 'error' && (
        <ErrorState title="That did not work" message={feedback.text}
          actions={<>{feedback.retry && <Button size="sm" color="secondary" onPress={() => { const retry = feedback.retry; setFeedback(null); retry?.() }}>Try again</Button>}<Button size="sm" color="link-color" className="min-h-6" onPress={() => setFeedback(null)}>Dismiss</Button></>} />
      )}
      {list.stale && (
        <Notice tone="warning" role="status" title="Showing the last list; the refresh failed">
          {savedReportErrorText(list.error)} <Button size="sm" color="link-color" className="min-h-6" onPress={() => void list.refetch()}>Try again</Button>
        </Notice>
      )}
      {list.status === 'loading' && <div role="status" aria-label="Loading saved reports" className="space-y-2">{[0, 1].map((i) => <Skeleton key={i} className="h-20 w-full" />)}</div>}
      {list.status === 'error' && <ErrorState title="Saved reports could not be loaded" message={savedReportErrorText(list.error)} actions={<Button size="sm" color="secondary" onPress={() => void list.refetch()}>Try again</Button>} />}
      {list.data && reports.length === 0 && <p className="rounded-lg bg-secondary p-3 text-sm text-secondary">No saved reports yet. Set the filters you want, then choose “Save this report”.</p>}
      {list.data && reports.length > 0 && (
        <ul aria-label="Saved reports" className="divide-y divide-secondary rounded-lg border border-secondary">
          {reports.map((report) => (
            <SavedRow key={report.id} report={report} busy={busyId === report.id} anyBusy={busyId !== null} onOpen={() => open(report)} onRun={() => void runNow(report)} onToggle={() => void toggleSchedule(report)}
              onHistory={() => setDialog({ kind: 'history', id: report.id })} onEdit={() => setDialog({ kind: 'edit', id: report.id })} onDelete={() => { setDeleteError(undefined); setDialog({ kind: 'delete', id: report.id }) }} />
          ))}
        </ul>
      )}
      {list.data && <p className="text-xs text-tertiary">{reports.length} of {list.data.limits.maxReports} saved reports, {list.data.limits.schedulesOn} of {list.data.limits.maxSchedules} schedules on.</p>}

      {dialog?.kind === 'save' && <SaveReportDialog mode={{ kind: 'create', search, today, metricIds }} onClose={() => setDialog(null)} onSaved={(_, text) => { setDialog(null); setFeedback({ tone: 'ok', text }) }} />}
      {dialog?.kind === 'edit' && target && <SaveReportDialog mode={{ kind: 'edit', report: target, search }} onClose={() => setDialog(null)} onSaved={(_, text) => { setDialog(null); setFeedback({ tone: 'ok', text }) }} />}
      {dialog?.kind === 'history' && target && <SavedReportHistory report={target} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'delete' && target && (
        <ConfirmDialog isOpen onOpenChange={(o) => { if (!o) setDialog(null) }} title="Delete this saved report?" confirmLabel="Delete saved report" destructive isBusy={busyId === target.id} error={deleteError} onConfirm={() => void confirmDelete(target)}>
          <p>{`“${target.name}” and its schedule will be removed. Files it already prepared stay available until they expire. This cannot be undone.`}</p>
        </ConfirmDialog>
      )}
    </section>
  )
}

function SavedRow({ report, busy, anyBusy, onOpen, onRun, onToggle, onHistory, onEdit, onDelete }: {
  report: SavedReportDto; busy: boolean; anyBusy: boolean; onOpen: () => void; onRun: () => void; onToggle: () => void; onHistory: () => void; onEdit: () => void; onDelete: () => void
}) {
  const periodText = !report.period ? 'Filters not readable'
    : report.period.kind === 'fixed' ? `${day(report.period.from)} to ${day(report.period.to)}`
      : `${RELATIVE_PERIOD_LABEL[report.period.preset]}${report.resolved ? `, now ${day(report.resolved.from)} to ${day(report.resolved.to)}` : ''}`
  const last = report.lastRun ? runView(report.lastRun) : null
  const zone = report.schedule?.timezone
  return (
    <li className="space-y-2 p-3 text-sm" data-saved-report={report.name}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 text-md font-semibold text-primary [overflow-wrap:anywhere]">{report.name}</h3>
        {report.scheduleStatus === 'on' && <Badge type="pill-color" size="sm" color="success" className="gap-1 whitespace-nowrap"><Clock className="size-3" aria-hidden="true" />Scheduled</Badge>}
        {report.scheduleStatus === 'off' && <Badge type="pill-color" size="sm" color="gray" className="gap-1 whitespace-nowrap"><PauseCircle className="size-3" aria-hidden="true" />Schedule paused</Badge>}
        {report.scheduleStatus === 'disabled' && <Badge type="pill-color" size="sm" color="warning" className="gap-1 whitespace-nowrap"><PauseCircle className="size-3" aria-hidden="true" />Schedule switched off</Badge>}
      </div>
      <p className="text-secondary"><span className="font-medium text-primary">Period</span> {periodText}. <span className="font-medium text-primary">File</span> {formatShort(report.format)}. <span className="font-medium text-primary">Filters</span> {report.scope ? filterSummary(report.scope) : 'not readable'}.</p>
      {report.problem && report.readable && <p className="text-secondary">{`These filters no longer work: ${report.problemMessage}`}</p>}
      {report.scheduleText && (
        <p className="text-secondary">
          {report.scheduleText}.{report.scheduleStatus === 'on' && report.nextRunAt ? ` Next run ${formatDateTime(report.nextRunAt, undefined, zone)}.` : ''}
          {report.scheduleStatus === 'off' ? ' Paused: it will not run until you resume it.' : ''}
        </p>
      )}
      {report.scheduleStatus === 'disabled' && (
        <Notice tone="warning" role="status" title="This schedule was switched off">
          {report.disabledMessage} Nothing was prepared. Fix it with Edit, then turn the schedule on again.
        </Notice>
      )}
      {!report.readable && report.scheduleStatus !== 'disabled' && <Notice tone="warning" role="status" title="The saved filters could not be read">{report.problemMessage} Edit the report to save it again.</Notice>}
      {report.lastRun && last && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-secondary" data-last-run={last.label}>
          <span className="font-medium text-primary">Last run</span>
          <Badge type="pill-color" size="sm" color={last.tone} className="whitespace-nowrap">{last.label}</Badge>
          <span>{formatDateTime(report.lastRun.scheduledFor ?? report.lastRun.requestedAt, undefined, zone)}</span>
          {last.downloadUrl && <a className="inline-flex min-h-6 items-center font-medium text-brand-secondary underline" href={last.downloadUrl} download={last.fileName ?? undefined}>{`Download ${last.fileName ?? 'file'}`}</a>}
          {last.detail && <span className={last.tone === 'error' ? 'text-error-primary' : undefined}>{last.detail}</span>}
        </p>
      )}
      {!report.lastRun && <p className="text-tertiary">Not run yet.</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" color="secondary" onPress={onOpen} isDisabled={anyBusy}>Open</Button>
        <Button size="sm" color="secondary" onPress={onRun} isLoading={busy} showTextWhileLoading isDisabled={anyBusy && !busy}>Run now</Button>
        <Button size="sm" color="secondary" onPress={onHistory}>History</Button>
        <Button size="sm" color="secondary" onPress={onEdit} isDisabled={anyBusy}>Edit</Button>
        {(report.scheduleStatus === 'on' || report.scheduleStatus === 'off') && (
          <Button size="sm" color="secondary" iconLeading={report.scheduleStatus === 'on' ? PauseCircle : PlayCircle} onPress={onToggle} isDisabled={anyBusy}>
            {report.scheduleStatus === 'on' ? 'Pause schedule' : 'Resume schedule'}
          </Button>
        )}
        <Button size="sm" color="secondary-destructive" onPress={onDelete} isDisabled={anyBusy}>Delete</Button>
      </div>
    </li>
  )
}
