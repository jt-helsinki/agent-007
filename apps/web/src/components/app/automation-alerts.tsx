import { Bell01 } from '@untitledui/icons'
import { useState } from 'react'
import { Button } from '@/components/base/buttons/button'
import { invalidateAfterAutomationWrite, useAutomationContext } from '@/hooks/use-automation'
import type { Load } from '@/hooks/use-listings'
import { ALERT_VIEWS, type AutomationSearch } from '@/lib/automation'
import { alertKindLabel, deliveryDisplay, fileReasonText, reasonText, severityLabel } from '@/lib/automation-messages'
import { formatCount, formatDateTime } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import type { AlertDto, AlertListDto, FailedFileDto } from '@/server/automation-dto'
import { SelectField } from './form-fields'
import { Pager } from './pager'
import { DisplayBadge } from './sales-badges'
import { EmptyState, ErrorState, Notice, TableSkeleton } from './states'

const VIEW_LABEL = { attention: 'Needs a look', all: 'All alerts' } as const

const RESEND_RESULT: Record<string, string> = { sent_again: 'Queued to send again.', nothing: 'Nothing to send again: it was already sent or is already waiting.', not_found: 'This alert is no longer recorded.' }

/** A button that acts on one row and says what happened next to it. The action is explicit and audited on the server; a repeat changes nothing. */
function RowAction({ label, ariaLabel, run }: { label: string; ariaLabel: string; run: () => Promise<string> }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  return (
    <div className="flex flex-col items-start gap-1">
      <Button size="sm" color="secondary" isLoading={busy} showTextWhileLoading aria-label={ariaLabel} onPress={async () => {
        if (busy) return
        setBusy(true)
        try { setMessage(await run()) } catch (e) { setMessage(publicMessage(e)) } finally { setBusy(false) }
      }}>{label}</Button>
      {message && <p role="status" className="text-sm text-secondary">{message}</p>}
    </div>
  )
}

function AlertItem({ alert, timeZone }: { alert: AlertDto; timeZone?: string | null }) {
  const { api, queryClient } = useAutomationContext()
  const d = deliveryDisplay(alert.deliveryState)
  const label = alertKindLabel(alert.kind)
  return (
    <li className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2"><span className="text-sm font-semibold text-primary">{label}</span><DisplayBadge d={d} /><span className="text-xs text-tertiary">{severityLabel(alert.severity)}</span></div>
        <p className="text-sm text-tertiary">
          {formatDateTime(alert.createdAt, undefined, timeZone)}{alert.attempts > 0 ? `. ${alert.attempts} ${alert.attempts === 1 ? 'attempt' : 'attempts'}` : ''}.
          {d.note ? ` ${d.note}` : ''}{alert.errorCode && alert.errorCode !== 'unknown' ? ` ${reasonText(alert.errorCode)}` : ''}
        </p>
      </div>
      {alert.canResend && (
        <RowAction label="Send again" ariaLabel={`Send again: ${label}`} run={async () => {
          const r = await api.resendAlert(alert.id)
          void invalidateAfterAutomationWrite(queryClient)
          return !r.ok ? RESEND_RESULT.not_found! : r.resent ? RESEND_RESULT.sent_again! : RESEND_RESULT.nothing!
        }} />
      )}
    </li>
  )
}

const FILE_RESULT: Record<string, string> = { not_found: 'This file is no longer recorded.', not_failed: 'It is no longer failed.', not_retryable: 'This failure is a decision or a fact, not a fault, so it is not retried.' }

function FailedFiles({ files, timeZone }: { files: Load<FailedFileDto[]>; timeZone?: string | null }) {
  const { api, queryClient } = useAutomationContext()
  if (files.status === 'loading') return <TableSkeleton label="Loading failed photos" rows={2} />
  if (files.status === 'error' || !files.data) return <ErrorState title="Could not load the failed photos" message={publicMessage(files.error)} actions={<Button size="sm" color="secondary" onPress={() => void files.refetch()}>Try again</Button>} />
  if (files.data.length === 0) return <p className="text-sm text-tertiary">No photo or video from Telegram has failed.</p>
  return (
    <ul aria-label="Failed photos and videos" className="divide-y divide-secondary overflow-hidden rounded-xl border border-secondary">
      {files.data.map((f) => (
        <li key={f.id} className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-semibold text-primary">{f.mediaKind === 'video' ? 'A video' : 'A photo'} from Telegram</p>
            <p className="text-sm text-tertiary">{fileReasonText(f.reason)} {formatDateTime(f.updatedAt, undefined, timeZone)}.{f.retryable ? '' : ' Retrying will not help.'}</p>
          </div>
          {f.retryable && (
            <RowAction label="Try again" ariaLabel={`Try again: ${f.mediaKind === 'video' ? 'video' : 'photo'} from Telegram`} run={async () => {
              const r = await api.retryFile(f.id)
              void invalidateAfterAutomationWrite(queryClient)
              return r.ok ? 'Queued to download again.' : FILE_RESULT[r.code]!
            }} />
          )}
        </li>
      ))}
    </ul>
  )
}

/** The Alerts tab: delivery of the notifications sent to the owner (failed or held back ones can be sent again) and the Telegram files that failed. */
export function AlertsPanel({ list, files, search, change, go, timeZone }: {
  list: Load<AlertListDto>
  files: Load<FailedFileDto[]>
  search: AutomationSearch
  change: (patch: Partial<AutomationSearch>) => void
  go: (next: AutomationSearch, replace?: boolean) => void
  timeZone?: string | null
}) {
  const view = search.aview ?? 'attention'
  const body = () => {
    if (list.status === 'loading') return <TableSkeleton label="Loading alerts" rows={3} />
    if (list.status === 'error' || !list.data) return <div className="p-4"><ErrorState title="Could not load the alerts" message={publicMessage(list.error)} actions={<Button size="sm" color="secondary" onPress={() => void list.refetch()}>Try again</Button>} /></div>
    const data = list.data
    if (data.total === 0) {
      return <EmptyState icon={Bell01} title={view === 'attention' ? 'No alert needs a look' : 'No alerts yet'} actions={view === 'attention' ? <Button size="md" color="secondary" onPress={() => change({ aview: 'all' })}>Show all alerts</Button> : undefined}>
        {view === 'attention' ? 'Every alert was delivered.' : 'Alerts are sent to you on Telegram when something needs you, for example a new product or two sales for one unit.'}
      </EmptyState>
    }
    if (data.items.length === 0) return <EmptyState title="No alerts on this page" actions={<Button size="md" color="secondary" onPress={() => go({ ...search, apage: undefined })}>Go to the first page</Button>}>There are {formatCount(data.total)} alerts in this view.</EmptyState>
    return <ul aria-label="Alerts" className="divide-y divide-secondary">{data.items.map((a) => <AlertItem key={a.id} alert={a} timeZone={timeZone} />)}</ul>
  }
  return (
    <div className="space-y-8">
      <section aria-labelledby="alerts-heading" className="space-y-3">
        <div className="space-y-0.5">
          <h2 id="alerts-heading" className="text-md font-semibold text-primary">Alerts to you</h2>
          <p className="max-w-prose text-sm text-tertiary">The messages sent to your Telegram chat. A message is never shown here, only what kind it was and whether it arrived.</p>
        </div>
        <SelectField label="Show" className="sm:max-w-56" value={view} onChange={(e) => change({ aview: e.target.value as (typeof ALERT_VIEWS)[number] })} options={ALERT_VIEWS.map((v) => ({ value: v, label: VIEW_LABEL[v] }))} />
        {list.stale && <Notice tone="warning" role="status" title="Showing older results">The latest refresh failed ({publicMessage(list.error)}). <Button size="sm" color="link-color" className="min-h-6" onPress={() => void list.refetch()}>Try again</Button></Notice>}
        <section aria-label="Alert results" aria-busy={list.status === 'loading' || list.fetching} className="overflow-hidden rounded-xl border border-secondary">{body()}</section>
        {list.data && <Pager page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} pageCount={Math.max(1, Math.ceil(list.data.total / list.data.pageSize))} onPage={(p) => go({ ...search, apage: p })} noun="Alerts" />}
      </section>
      <section aria-labelledby="files-heading" className="space-y-3">
        <div className="space-y-0.5">
          <h2 id="files-heading" className="text-md font-semibold text-primary">Photos and videos that failed</h2>
          <p className="max-w-prose text-sm text-tertiary">Files sent to the Telegram bot that could not be saved. Only a failure of the temporary kind can be tried again.</p>
        </div>
        <FailedFiles files={files} timeZone={timeZone} />
      </section>
    </div>
  )
}
