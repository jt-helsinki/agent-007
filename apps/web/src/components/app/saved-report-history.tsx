import { useState } from 'react'
import { Heading } from 'react-aria-components'
import { Dialog, Modal, ModalOverlay } from '@/components/application/modals/modal'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { invalidateSaved, useSavedReportRuns } from '@/hooks/use-saved-reports'
import { useReportsContext } from '@/hooks/use-reports'
import { formatDate, formatDateTime } from '@/lib/format'
import { isTransientError, savedReportErrorText } from '@/lib/saved-report-messages'
import { runView } from '@/lib/saved-reports'
import type { SavedReportDto, SavedReportRunDto } from '@/server/saved-report-dto'
import { ErrorState, Notice, Skeleton } from './states'

const day = (local: string) => formatDate(`${local}T00:00:00Z`, undefined, 'UTC')

/**
 * The run history of one saved report: every scheduled and manual run with the status of its file (preparing, ready with its download link and expiry, failed with the fixed reason,
 * expired), a run that could not start because the filters no longer validate, and how many earlier runs a downtime skipped. A run that failed or expired can be run again. A failed
 * refresh keeps the older list and says so. The download link is the authenticated route; nothing here reads a file.
 */
export function SavedReportHistory({ report, onClose }: { report: SavedReportDto; onClose: () => void }) {
  const { saved, queryClient, timeZone } = useReportsContext()
  const runs = useSavedReportRuns(report.id)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const zone = report.schedule?.timezone ?? report.scope?.timezone ?? timeZone ?? undefined

  async function runAgain() {
    if (busy || !saved) return
    setBusy(true)
    setError(null)
    try {
      await saved.run(report.id)
      await invalidateSaved(queryClient)
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalOverlay isOpen onOpenChange={(open) => { if (!open) onClose() }} isDismissable>
      <Modal className="max-w-2xl">
        <Dialog aria-label={`History of ${report.name}`}>
          <div className="space-y-4 p-6">
            <Heading slot="title" className="text-lg font-semibold text-primary [overflow-wrap:anywhere]">{`History: ${report.name}`}</Heading>
            <p className="text-sm text-secondary">Each run prepares one file from the figures at that moment. Files are kept for a limited time and then removed.</p>
            {runs.stale && (
              <Notice tone="warning" role="status" title="Showing the last list; the refresh failed">
                {savedReportErrorText(runs.error)} <Button size="sm" color="link-color" className="min-h-6" onPress={() => void runs.refetch()}>Try again</Button>
              </Notice>
            )}
            {error !== null && (
              <ErrorState title="The report could not be started" message={savedReportErrorText(error)}
                actions={isTransientError(error) ? <Button size="sm" color="secondary" onPress={() => void runAgain()}>Try again</Button> : undefined} />
            )}
            {runs.status === 'loading' && <div role="status" aria-label="Loading the history" className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16 w-full" />)}</div>}
            {runs.status === 'error' && (
              <ErrorState title="The history could not be loaded" message={savedReportErrorText(runs.error)} actions={<Button size="sm" color="secondary" onPress={() => void runs.refetch()}>Try again</Button>} />
            )}
            {runs.data && runs.data.runs.length === 0 && <p className="rounded-lg bg-secondary p-3 text-sm text-secondary">No runs yet. Use “Run now”{report.scheduleStatus === 'on' ? ', or wait for the next scheduled run' : ''}.</p>}
            {runs.data && runs.data.runs.length > 0 && (
              <ul aria-label="Runs" className="divide-y divide-secondary rounded-lg border border-secondary">
                {runs.data.runs.map((run) => <RunRow key={run.id} run={run} zone={zone} onRunAgain={() => void runAgain()} busy={busy} />)}
              </ul>
            )}
            <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <Button color="secondary" size="md" onPress={() => void runAgain()} isLoading={busy} showTextWhileLoading isDisabled={!saved}>Run now</Button>
              <Button color="primary" size="md" onPress={onClose} autoFocus>Close</Button>
            </div>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

function RunRow({ run, zone, onRunAgain, busy }: { run: SavedReportRunDto; zone: string | undefined; onRunAgain: () => void; busy: boolean }) {
  const view = runView(run)
  const exp = run.export
  const when = run.trigger === 'schedule' && run.scheduledFor ? `Scheduled for ${formatDateTime(run.scheduledFor, undefined, zone)}` : `Run now, ${formatDateTime(run.requestedAt, undefined, zone)}`
  return (
    <li className="space-y-1.5 p-3 text-sm" data-run-status={view.label}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-primary">{when}</span>
        <Badge type="pill-color" size="sm" color={view.tone} className="whitespace-nowrap">{view.label}</Badge>
      </div>
      {exp && <p className="text-secondary">Period {day(exp.scope.from)} to {day(exp.scope.to)} ({exp.scope.timezone}){exp.asOf ? `, as of ${formatDateTime(exp.asOf, undefined, zone)}` : ''}</p>}
      {run.missedRuns > 0 && <p className="text-secondary">{`This run also covers ${run.missedRuns} earlier scheduled ${run.missedRuns === 1 ? 'run' : 'runs'} that did not happen on time (the app was not running). It ran once, not ${run.missedRuns + 1} times.`}</p>}
      {view.detail && <p role={view.tone === 'error' ? 'alert' : undefined} className={view.tone === 'error' ? 'text-error-primary' : 'text-secondary'}>{view.detail}</p>}
      {view.downloadUrl && (
        <p className="text-secondary">
          <a className="inline-flex min-h-6 items-center font-medium text-brand-secondary underline" href={view.downloadUrl} download={view.fileName ?? undefined}>{`Download ${view.fileName ?? 'file'}`}</a>
          {exp?.expiresAt ? ` (available until ${exp.expiresAt.slice(0, 10)})` : ''}
        </p>
      )}
      {(view.tone === 'error' || view.label === 'Expired') && <Button size="sm" color="secondary" onPress={onRunAgain} isDisabled={busy}>Run again</Button>}
    </li>
  )
}
