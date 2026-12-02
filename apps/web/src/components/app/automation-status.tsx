import { AlertTriangle, CheckCircle } from '@untitledui/icons'
import { useState, type ReactNode } from 'react'
import { Button } from '@/components/base/buttons/button'
import { invalidateAfterAutomationWrite, useAutomationContext } from '@/hooks/use-automation'
import { formatCount, formatDateTime } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import { formatAgeSeconds } from '@/lib/operations'
import { relativeSeconds } from '@/lib/automation'
import { attentionText, jobTypeLabel, outcomeDisplay, rateLimitText, reasonText, reconcileDisplay, repairSummary, REPAIR_TEXT } from '@/lib/automation-messages'
import type { AutomationOverviewDto } from '@/server/automation-dto'
import { REPAIR_KINDS } from '@/server/automation-schemas'
import { ConfirmDialog } from './confirm-dialog'
import { DisplayBadge } from './sales-badges'
import { Notice } from './states'

type Tone = 'success' | 'warning' | 'error' | 'gray'

function Section({ id, title, description, children }: { id: string; title: string; description?: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <div className="space-y-0.5">
        <h2 id={id} className="text-md font-semibold text-primary">{title}</h2>
        {description && <p className="max-w-prose text-sm text-tertiary">{description}</p>}
      </div>
      {children}
    </section>
  )
}

/** A number with its name. The name comes first in the markup so a screen reader hears "Waiting: 3". */
function Figure({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <div className="rounded-xl border border-secondary p-4">
      <dt className="text-sm text-tertiary">{label}</dt>
      <dd className="mt-1 text-display-xs font-semibold text-primary tabular-nums">{value}</dd>
      {note && <dd className="mt-0.5 text-xs text-tertiary">{note}</dd>}
    </div>
  )
}

const WORKER: Record<string, { tone: Tone; label: string }> = {
  ok: { tone: 'success', label: 'Running' }, stale: { tone: 'error', label: 'Not responding' }, none: { tone: 'gray', label: 'Not reported yet' },
}
const TELEGRAM: Record<string, { tone: Tone; label: string }> = {
  not_configured: { tone: 'gray', label: 'Not connected' }, running: { tone: 'success', label: 'Connected' }, backoff: { tone: 'warning', label: 'Retrying' }, conflict: { tone: 'error', label: 'Conflict' },
  unauthorized: { tone: 'error', label: 'Token rejected' }, stopped: { tone: 'warning', label: 'Stopped' }, stale: { tone: 'warning', label: 'No recent report' },
}
const SYNC: Record<string, { tone: Tone; label: string }> = { ok: { tone: 'success', label: 'Up to date' }, stale: { tone: 'warning', label: 'Behind' }, provider_delay: { tone: 'gray', label: 'Marketplace is slow' } }
const SCOPE: Record<string, string> = { orders: 'Orders', reconcile: 'Listing comparison' }
const badge = (t: { tone: Tone; label: string } | undefined, fallback: string) => <DisplayBadge d={{ label: t?.label ?? fallback, tone: t ? t.tone : 'warning', icon: t?.tone === 'success' ? CheckCircle : AlertTriangle }} />

const REPAIR_ORDER = REPAIR_KINDS

/** One repair: a labelled button, an explicit confirmation naming the effect, and the counts it returned. Safe to repeat. */
function RepairRow({ kind }: { kind: (typeof REPAIR_KINDS)[number] }) {
  const { api, queryClient } = useAutomationContext()
  const text = REPAIR_TEXT[kind]!
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [result, setResult] = useState<string | null>(null)
  async function run() {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      const r = await api.repair(kind)
      setResult(repairSummary(r.kind, r.counts))
      setOpen(false)
      void invalidateAfterAutomationWrite(queryClient)
    } catch (e) {
      setError(publicMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-semibold text-primary">{text.title}</p>
        <p className="text-sm text-tertiary">{text.help}</p>
        {result && <p role="status" className="text-sm text-secondary">{result}</p>}
      </div>
      <Button size="sm" color="secondary" data-repair={kind} onPress={() => { setError(undefined); setOpen(true) }}>{text.title}</Button>
      <ConfirmDialog isOpen={open} onOpenChange={(o) => !busy && setOpen(o)} title={text.title} confirmLabel={text.title} isBusy={busy} error={error} onConfirm={() => void run()}>
        <p>{text.help}</p>
        <p>It is recorded in the history of changes under your name. Nothing is sent to a marketplace.</p>
      </ConfirmDialog>
    </li>
  )
}

/** The status dashboard: what needs attention, the worker and syncing, the queue, open marketplace changes, alert delivery, photos, comparison runs, recent retries and repairs. */
export function AutomationStatus({ data, timeZone, onOpenTasks, onOpenAlerts }: { data: AutomationOverviewDto; timeZone?: string | null; onOpenTasks: () => void; onOpenAlerts: () => void }) {
  const when = (iso: string) => formatDateTime(iso, undefined, timeZone)
  const now = new Date(data.checkedAt).getTime()
  const h = data.health
  const reasons = h.reasons
  const nothing = data.attention.length === 0 && reasons.length === 0
  return (
    <div className="space-y-8">
      <Section id="attention-heading" title="Needs your attention">
        {nothing ? (
          <p className="flex items-center gap-2 rounded-xl border border-secondary p-4 text-sm text-secondary"><CheckCircle className="size-5 shrink-0 text-fg-success-secondary" aria-hidden="true" />Nothing needs your attention. Tasks are running and syncing is up to date.</p>
        ) : (
          <ul aria-label="Needs your attention" className="space-y-2">
            {reasons.map((r) => (
              <li key={r.code}><Notice tone="warning" title={r.title}>{r.detail}</Notice></li>
            ))}
            {data.attention.map((a) => {
              const t = attentionText(a.code, a.count)
              return (
                <li key={a.code}>
                  <Notice tone={a.severity === 'info' ? 'info' : 'warning'} title={t.title}>
                    {t.detail}{' '}
                    {(a.code === 'jobs_failed' || a.code === 'queue_lag' || a.code === 'jobs_stuck') && <Button size="sm" color="link-color" className="min-h-6" onPress={onOpenTasks}>Open tasks</Button>}
                    {(a.code === 'alerts_failed' || a.code === 'photos_failed') && <Button size="sm" color="link-color" className="min-h-6" onPress={onOpenAlerts}>Open alerts</Button>}
                  </Notice>
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      <Section id="workers-heading" title="Worker and syncing" description="Read from the database. The worker reports here; this page never contacts a marketplace or Telegram.">
        <ul className="divide-y divide-secondary overflow-hidden rounded-xl border border-secondary">
          <li className="flex flex-col gap-1 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-6">
            <span className="flex items-center gap-3 sm:w-56 sm:shrink-0"><span className="text-sm font-semibold text-primary">Background worker</span>{badge(WORKER[h.worker.state], 'Not confirmed')}</span>
            <span className="text-sm text-tertiary">{h.worker.ageSeconds !== null ? `Last heartbeat ${formatAgeSeconds(h.worker.ageSeconds)} ago.` : 'It has not reported yet.'}</span>
          </li>
          <li className="flex flex-col gap-1 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-6">
            <span className="flex items-center gap-3 sm:w-56 sm:shrink-0"><span className="text-sm font-semibold text-primary">Telegram</span>{badge(TELEGRAM[h.telegram.state], 'Not confirmed')}</span>
            <span className="text-sm text-tertiary">{h.telegram.lastPollAt ? `Last check ${when(h.telegram.lastPollAt)}.` : 'No check reported.'}</span>
          </li>
          {h.sync.accounts.length === 0 ? (
            <li className="px-4 py-3.5 text-sm text-tertiary">No marketplace account is being synced yet.</li>
          ) : h.sync.accounts.map((a) => (
            <li key={`${a.accountId}:${a.scope}`} className="flex flex-col gap-1 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-6">
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:w-56 sm:shrink-0"><span className="text-sm font-semibold text-primary [overflow-wrap:anywhere]">{a.accountName}: {SCOPE[a.scope] ?? 'Sync'}</span>{badge(SYNC[a.state], 'Not confirmed')}</span>
              <span className="text-sm text-tertiary">
                {a.lastSuccessAt ? `Last success ${formatAgeSeconds(a.ageSeconds)} ago` : `No success yet (${formatAgeSeconds(a.ageSeconds)} since connecting)`}; behind after {formatAgeSeconds(a.thresholdSeconds)}.
                {a.needsReconnect ? ' The account needs to be reconnected.' : ''}
              </span>
            </li>
          ))}
          {data.rateLimits.map((r) => (
            <li key={r.accountId} className="flex flex-col gap-1 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-6">
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:w-56 sm:shrink-0"><span className="text-sm font-semibold text-primary [overflow-wrap:anywhere]">{r.accountName}</span><DisplayBadge d={{ label: 'Slowed down', tone: 'gray', icon: AlertTriangle }} /></span>
              <span className="text-sm text-tertiary">{rateLimitText(r.code)} Work resumes {relativeSeconds((new Date(r.until).getTime() - now) / 1000)}{r.consecutive > 1 ? ` (${r.consecutive} times in a row)` : ''}.</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section id="queue-heading" title="Task queue">
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Figure label="Waiting" value={formatCount(data.jobs.queued)} note={data.jobs.retrying > 0 ? `${formatCount(data.jobs.retrying)} retrying` : undefined} />
          <Figure label="Running" value={formatCount(data.jobs.running)} />
          <Figure label="Longest wait" value={data.jobs.oldestDueSeconds === null ? 'None' : formatAgeSeconds(data.jobs.oldestDueSeconds)} note={data.jobs.dueWaiting > 0 ? `${formatCount(data.jobs.dueWaiting)} due` : undefined} />
          <Figure label="Failed, last 7 days" value={formatCount(data.jobs.failed)} />
          <Figure label="Done, last 24 hours" value={formatCount(data.jobs.succeededLastDay)} />
          <Figure label="Failed, last 24 hours" value={formatCount(data.jobs.failedLastDay)} />
        </dl>
      </Section>

      <Section id="other-heading" title="Changes, alerts and photos">
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Figure label="Marketplace changes in progress" value={formatCount(data.intents.open)} />
          <Figure label="Outcome not confirmed" value={formatCount(data.intents.uncertain)} note="Checked before anything is repeated" />
          <Figure label="Alerts waiting to send" value={formatCount(data.notifications.pending)} note={data.notifications.failed + data.notifications.suppressed > 0 ? `${formatCount(data.notifications.failed + data.notifications.suppressed)} not sent` : undefined} />
          <Figure label="Photos and videos not saved" value={formatCount(data.media.filesFailed + data.media.imagesFailed)} note={data.media.filesPending + data.media.imagesPending > 0 ? `${formatCount(data.media.filesPending + data.media.imagesPending)} still working` : undefined} />
        </dl>
      </Section>

      <Section id="reconcile-heading" title="Comparison with marketplaces" description="The read-only check that compares our listings with each marketplace. It never changes a listing or stock.">
        {data.reconciliation.length === 0 ? <p className="text-sm text-tertiary">No comparison has run yet.</p> : (
          <ul className="divide-y divide-secondary overflow-hidden rounded-xl border border-secondary">
            {data.reconciliation.map((r) => (
              <li key={r.accountId} className="flex flex-col gap-1 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-6">
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:w-56 sm:shrink-0"><span className="text-sm font-semibold text-primary [overflow-wrap:anywhere]">{r.accountName}</span><DisplayBadge d={reconcileDisplay(r.lastCode)} /></span>
                <span className="text-sm text-tertiary">{r.lastFinishedAt ? `Last run ${when(r.lastFinishedAt)}` : 'Has not run yet'}{r.lastSuccessAt ? `; last full success ${when(r.lastSuccessAt)}` : ''}.</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section id="retries-heading" title="Recent retries" description={`Last 24 hours: ${formatCount(data.retrySummary.events)} ${data.retrySummary.events === 1 ? 'event' : 'events'}, ${formatCount(data.retrySummary.deferred)} waiting for a marketplace, ${formatCount(data.retrySummary.exhausted)} gave up. Reasons are fixed codes; no text from a marketplace is kept.`}>
        {data.retries.length === 0 ? <p className="text-sm text-tertiary">Nothing has been retried recently.</p> : (
          <ul aria-label="Recent retries" className="divide-y divide-secondary overflow-hidden rounded-xl border border-secondary">
            {data.retries.map((r, i) => (
              <li key={`${r.occurredAt}:${i}`} className="flex flex-col gap-1 px-4 py-3 text-sm sm:flex-row sm:items-center sm:gap-6">
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:w-72 sm:shrink-0"><span className="font-semibold text-primary">{jobTypeLabel(r.jobType)}</span><DisplayBadge d={outcomeDisplay(r.outcome)} /></span>
                <span className="text-tertiary">{reasonText(r.reasonCode)} <span className="whitespace-nowrap">{when(r.occurredAt)}</span></span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section id="repair-heading" title="Repairs" description="Each one is safe to repeat, asks you first and is recorded under your name. None of them contacts a marketplace.">
        <ul className="divide-y divide-secondary overflow-hidden rounded-xl border border-secondary">
          {REPAIR_ORDER.map((k) => <RepairRow key={k} kind={k} />)}
        </ul>
      </Section>
    </div>
  )
}
