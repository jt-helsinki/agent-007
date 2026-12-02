import { useState, type ReactNode } from 'react'
import { Button } from '@/components/base/buttons/button'
import { invalidateAfterAutomationWrite, jobKey, useAutomationContext, useCorrelation, useJob } from '@/hooks/use-automation'
import { formatDateTime } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import {
  actorLabel, alertKindLabel, auditActionLabel, deliveryDisplay, intentDisplay, intentTypeLabel, jobDisplay, jobTypeLabel, outcomeDisplay, reasonText, retryRefusalText,
} from '@/lib/automation-messages'
import type { CorrelationDto, JobDetailDto } from '@/server/automation-dto'
import { ConfirmDialog } from './confirm-dialog'
import { DisplayBadge } from './sales-badges'
import { SideDrawer } from './side-drawer'
import { ErrorState, Notice, Skeleton } from './states'

function Block({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h3 id={id} className="text-md font-semibold text-primary">{title}</h3>
      {children}
    </section>
  )
}
const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex flex-col gap-0.5 py-2 sm:flex-row sm:gap-6"><dt className="text-sm text-tertiary sm:w-40 sm:shrink-0">{label}</dt><dd className="min-w-0 text-sm text-primary [overflow-wrap:anywhere]">{children}</dd></div>
)

/** The owner's retry: explicit, with the effect stated. A refusal from the server becomes its sentence; nothing is retried blindly. */
function RetrySection({ detail, onDone }: { detail: JobDetailDto; onDone: (message: string) => void }) {
  const { api, queryClient } = useAutomationContext()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const label = jobTypeLabel(detail.job.jobType)
  if (!detail.retry.allowed) {
    return detail.job.status === 'failed'
      ? <Notice title="This task cannot be retried from here">{retryRefusalText(detail.retry.code)}</Notice>
      : null
  }
  async function run() {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      const r = await api.retryJob(detail.job.id)
      setOpen(false)
      if (r.ok) onDone('The task was handed back to the queue. The worker runs it again from the start.')
      else onDone(retryRefusalText(r.code))
      void invalidateAfterAutomationWrite(queryClient)
    } catch (e) {
      setError(publicMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-2">
      <p className="text-sm text-secondary">A failed task can be handed back to the queue. It keeps its original input and its reference, and gets all its attempts again.</p>
      <Button size="md" data-retry-job onPress={() => { setError(undefined); setOpen(true) }}>Retry this task</Button>
      <ConfirmDialog isOpen={open} onOpenChange={(o) => !busy && setOpen(o)} title="Retry this task?" confirmLabel="Retry this task" isBusy={busy} error={error} onConfirm={() => void run()}>
        <p><strong>{label}</strong> will run again from the start with the input it already has. No new task is created.</p>
        {detail.intent && <p>It carries a marketplace change. The worker checks what the marketplace already did before it writes, and uses the same idempotency key, so nothing is done twice.</p>}
        <p>The retry is recorded in the history of changes under your name.</p>
      </ConfirmDialog>
    </div>
  )
}

function Linked({ id, correlation, timeZone }: { id: string; correlation: ReturnType<typeof useCorrelation>; timeZone?: string | null }) {
  const c: CorrelationDto | undefined = correlation.data
  if (correlation.status === 'loading') return <div role="status" aria-label="Loading linked activity" className="space-y-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /></div>
  if (correlation.status === 'error' || !c) return <ErrorState title="Could not load the linked activity" message={publicMessage(correlation.error)} actions={<Button size="sm" color="secondary" onPress={() => void correlation.refetch()}>Try again</Button>} />
  const when = (iso: string) => formatDateTime(iso, undefined, timeZone)
  return (
    <div className="space-y-4" data-correlation={id}>
      <div>
        <h4 className="text-sm font-semibold text-primary">Tasks ({c.jobs.length})</h4>
        <ul className="mt-1 space-y-1 text-sm text-secondary">{c.jobs.map((j) => <li key={j.id} className="flex flex-wrap items-center gap-2">{jobTypeLabel(j.jobType)} <DisplayBadge d={jobDisplay(j)} /></li>)}</ul>
      </div>
      {c.intents.length > 0 && (
        <div>
          <h4 className="text-sm font-semibold text-primary">Marketplace changes ({c.intents.length})</h4>
          <ul className="mt-1 space-y-1 text-sm text-secondary">{c.intents.map((i) => <li key={i.id} className="flex flex-wrap items-center gap-2">{intentTypeLabel(i.operationType)} <DisplayBadge d={intentDisplay(i.status)} />{i.errorCode ? <span className="text-tertiary">{reasonText(i.errorCode)}</span> : null}</li>)}</ul>
        </div>
      )}
      {c.notifications.length > 0 && (
        <div>
          <h4 className="text-sm font-semibold text-primary">Alerts ({c.notifications.length})</h4>
          <ul className="mt-1 space-y-1 text-sm text-secondary">{c.notifications.map((n) => <li key={n.id} className="flex flex-wrap items-center gap-2">{alertKindLabel(n.kind)} <DisplayBadge d={deliveryDisplay(n.deliveryState)} /></li>)}</ul>
        </div>
      )}
      <div>
        <h4 className="text-sm font-semibold text-primary">Recorded changes ({c.audit.length})</h4>
        {c.audit.length === 0 ? <p className="mt-1 text-sm text-tertiary">None recorded under this reference.</p> : (
          <ul className="mt-1 space-y-1 text-sm text-secondary">{c.audit.map((a) => <li key={a.id}>{auditActionLabel(a.action)} <span className="text-tertiary">by {actorLabel(a.actorType).toLowerCase()}, {when(a.occurredAt)}</span></li>)}</ul>
        )}
      </div>
    </div>
  )
}

/** One task: its state, why it failed (a fixed sentence), every retry the system made, the marketplace change it carries, what its reference links, and the owner's retry. */
export function JobDrawer({ jobId, label, timeZone, onClose, onFilterByReference }: { jobId: string; label: string; timeZone?: string | null; onClose: () => void; onFilterByReference: (id: string) => void }) {
  const { queryClient } = useAutomationContext()
  const q = useJob(jobId)
  const detail = q.data
  const correlationId = detail?.job.correlationId ?? null
  const [showLinked, setShowLinked] = useState(false)
  const linked = useCorrelation(showLinked ? correlationId : null)
  const [message, setMessage] = useState<string | null>(null)
  const when = (iso: string | null) => (iso ? formatDateTime(iso, undefined, timeZone) : 'Not yet')
  return (
    <SideDrawer label={`Task: ${label}`} title={label} subtitle={detail ? <DisplayBadge d={jobDisplay(detail.job)} /> : undefined} onRequestClose={onClose}>
      {q.status === 'loading' ? (
        <div role="status" aria-label="Loading task" className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-5 w-full" />)}</div>
      ) : q.status === 'error' || !detail ? (
        <ErrorState title="Could not load this task" message={publicMessage(q.error)} actions={<Button size="sm" color="secondary" onPress={() => void q.refetch()}>Try again</Button>} />
      ) : (
        <>
          {message && <Notice role="status" title="Done">{message}</Notice>}
          <Block id="job-summary" title="Summary">
            <dl className="divide-y divide-secondary">
              <Row label="Status">{jobDisplay(detail.job).label}{jobDisplay(detail.job).note ? `. ${jobDisplay(detail.job).note}` : ''}</Row>
              {detail.job.errorCode && <Row label="Why it failed">{reasonText(detail.job.errorCode)}</Row>}
              <Row label="Attempts">{detail.job.attempts} of {detail.job.maxAttempts}</Row>
              {detail.job.account && <Row label="Marketplace account">{detail.job.account.name}</Row>}
              <Row label="Runs at">{when(detail.job.runAt)}</Row>
              <Row label="Started">{when(detail.job.startedAt)}</Row>
              <Row label="Finished">{when(detail.job.finishedAt)}</Row>
              <Row label="Reference">{correlationId ? <code className="rounded-sm bg-secondary px-1 text-xs">{correlationId}</code> : 'None'}</Row>
            </dl>
          </Block>

          <Block id="job-retry" title="Retry">
            {!detail.retry.allowed && detail.job.status !== 'failed' ? <p className="text-sm text-tertiary">{retryRefusalText(detail.retry.code)}</p> : null}
            <RetrySection detail={detail} onDone={(m) => { setMessage(m); void queryClient.invalidateQueries({ queryKey: jobKey(jobId) }) }} />
          </Block>

          {detail.intent && (
            <Block id="job-intent" title="Marketplace change">
              <div className="flex flex-wrap items-center gap-2 text-sm text-secondary">{intentTypeLabel(detail.intent.operationType)} <DisplayBadge d={intentDisplay(detail.intent.status)} /> <span className="text-tertiary">{detail.intent.attempts} {detail.intent.attempts === 1 ? 'attempt' : 'attempts'}</span></div>
              {intentDisplay(detail.intent.status).note && <p className="text-sm text-tertiary">{intentDisplay(detail.intent.status).note}</p>}
              {detail.intent.errorCode && <p className="text-sm text-tertiary">{reasonText(detail.intent.errorCode)}</p>}
            </Block>
          )}

          <Block id="job-history" title="Retry history">
            {detail.retries.length === 0 ? <p className="text-sm text-tertiary">No retry has been recorded for this task.</p> : (
              <ul aria-label="Retry history" className="divide-y divide-secondary rounded-lg border border-secondary">
                {detail.retries.map((r) => (
                  <li key={r.id} className="space-y-1 px-3 py-2.5 text-sm">
                    <div className="flex flex-wrap items-center gap-2"><span className="font-semibold text-primary">Attempt {r.attempt} of {r.maxAttempts}</span><DisplayBadge d={outcomeDisplay(r.outcome)} /></div>
                    <p className="text-tertiary">{reasonText(r.reasonCode)} {when(r.occurredAt)}{r.nextRunAt ? `. Next try ${when(r.nextRunAt)}` : ''}.</p>
                  </li>
                ))}
              </ul>
            )}
          </Block>

          {correlationId && (
            <Block id="job-linked" title="Linked activity">
              <p className="text-sm text-tertiary">Everything that shares the reference above: other tasks, marketplace changes, alerts and the changes recorded in the history.</p>
              <div className="flex flex-wrap gap-3">
                {!showLinked && <Button size="sm" color="secondary" onPress={() => setShowLinked(true)}>Show linked activity</Button>}
                <Button size="sm" color="secondary" onPress={() => onFilterByReference(correlationId)}>List only these tasks</Button>
              </div>
              {showLinked && <Linked id={correlationId} correlation={linked} timeZone={timeZone} />}
            </Block>
          )}
        </>
      )}
    </SideDrawer>
  )
}
