import { Activity, Bell01, CheckCircle, Clock, HardDrive, LogOut01, Stars01, User01, XCircle, AlertTriangle } from '@untitledui/icons'
import { useEffect, useState, type FC, type ReactNode } from 'react'
import { ErrorState, Notice, PageHeader, Skeleton } from '@/components/app/states'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { Toggle } from '@/components/base/toggle/toggle'
import { useDirtyRegistry } from '@/hooks/dirty-registry'
import { formatCount, formatDateTime } from '@/lib/format'
import { errorCode, messageForCode, publicMessage } from '@/lib/messages'
import { CHAT_ID_RE, formatAgeSeconds, formatStorageBytes } from '@/lib/operations'
import type { OperationsStatusDto, SaveNotificationsResultDto, TelegramStateDto } from '@/server/operations-dto'

export type StatusLoad = { status: 'loading' | 'error' | 'ready'; data?: OperationsStatusDto | undefined; error?: unknown; refetch: () => unknown }

type Tone = 'success' | 'warning' | 'error' | 'gray'
const TONE_ICON: Record<Tone, FC<{ className?: string }>> = { success: CheckCircle, warning: AlertTriangle, error: XCircle, gray: Clock }

// Status is TEXT + ICON + COLOUR (docs/product-design.md §3): colour never carries the meaning alone.
function StateBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  const Icon = TONE_ICON[tone]
  return (
    <Badge type="pill-color" size="sm" color={tone} className="gap-1 whitespace-nowrap">
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {children}
    </Badge>
  )
}

function Row({ label, badge, children }: { label: string; badge?: ReactNode; children?: ReactNode }) {
  return (
    <li className="flex flex-col gap-1 px-4 py-3.5 sm:flex-row sm:items-start sm:gap-6">
      <div className="flex items-center gap-3 sm:w-56 sm:shrink-0">
        <span className="text-sm font-semibold text-primary">{label}</span>
        {badge}
      </div>
      <div className="min-w-0 flex-1 space-y-0.5 text-sm text-tertiary [overflow-wrap:anywhere]">{children}</div>
    </li>
  )
}

function Section({ id, title, icon: Icon, description, children }: { id: string; title: string; icon: FC<{ className?: string }>; description?: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <div className="space-y-0.5">
        <h2 id={id} className="flex items-center gap-2 text-md font-semibold text-primary">
          <Icon className="size-5 text-fg-quaternary" aria-hidden="true" />
          {title}
        </h2>
        {description && <p className="max-w-prose text-sm text-tertiary">{description}</p>}
      </div>
      {children}
    </section>
  )
}

const List = ({ children }: { children: ReactNode }) => <ul className="divide-y divide-secondary overflow-hidden rounded-xl border border-secondary">{children}</ul>

const TELEGRAM: Record<TelegramStateDto, { tone: Tone; label: string; detail: string }> = {
  not_configured: { tone: 'gray', label: 'Not connected', detail: 'No bot token is set on the worker, so Telegram photo capture is off.' },
  running: { tone: 'success', label: 'Connected', detail: 'The bot is listening for photos.' },
  backoff: { tone: 'warning', label: 'Retrying', detail: 'The last request to Telegram failed. It retries automatically.' },
  conflict: { tone: 'error', label: 'Conflict', detail: 'Another program or a webhook is using the same bot.' },
  unauthorized: { tone: 'error', label: 'Token rejected', detail: 'Telegram refused the bot token. Replace it in the worker settings.' },
  stopped: { tone: 'warning', label: 'Stopped', detail: 'The bot listener is not running.' },
  stale: { tone: 'warning', label: 'No recent report', detail: 'The worker has not reported Telegram status for a while.' },
}

export function SettingsView({ state, email, timeZone, saveNotifications, onSaved, onSignOut, accounts }: {
  state: StatusLoad
  /** The Marketplace accounts section (task M03); provided by the route together with its data layer. */
  accounts?: ReactNode
  email: string
  timeZone?: string | null
  saveNotifications: (input: { enabled: boolean; chatId?: string }) => Promise<SaveNotificationsResultDto>
  onSaved: () => void
  onSignOut: () => void
}) {
  const when = (iso: string | null) => (iso ? formatDateTime(iso, undefined, timeZone) : null)
  const d = state.data
  return (
    <div className="space-y-8">
      <PageHeader title="Settings" description="Marketplace accounts, status of the background services, your notifications, storage and your account." />

      {accounts}

      {state.status === 'error' && !d ? (
        <ErrorState title="Could not load the status" message={publicMessage(state.error)} actions={<Button size="sm" color="secondary" onPress={() => void state.refetch()}>Try again</Button>} />
      ) : !d ? (
        <div role="status" aria-label="Loading settings" className="space-y-3">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-16 w-full" />)}
        </div>
      ) : (
        <>
          {state.status === 'error' && <Notice tone="warning" role="status" title="Showing the last known status">The latest refresh failed. {publicMessage(state.error)}</Notice>}

          <Section id="status-heading" title="Status" icon={Activity} description="Read from the database. The worker and the backup script report here; the web app never contacts Telegram itself.">
            <List>
              <Row label="Background worker" badge={<StateBadge tone={d.worker.state === 'ok' ? 'success' : d.worker.state === 'stale' ? 'error' : 'gray'}>{d.worker.state === 'ok' ? 'Running' : d.worker.state === 'stale' ? 'Not responding' : 'No heartbeat yet'}</StateBadge>}>
                {d.worker.ageSeconds !== null && <p>Last heartbeat {formatAgeSeconds(d.worker.ageSeconds)} ago{d.worker.version ? ` (version ${d.worker.version})` : ''}.</p>}
                {d.worker.state === 'none' && <p>The worker has not reported yet. It starts reporting once your account exists and it is running.</p>}
                <p>
                  {d.jobs.lastFinishedAt ? `Last job finished ${when(d.jobs.lastFinishedAt)}.` : 'No job has finished yet.'} {formatCount(d.jobs.queued)} waiting, {formatCount(d.jobs.failed)} failed.
                </p>
              </Row>
              <Row label="Telegram" badge={<StateBadge tone={TELEGRAM[d.telegram.state].tone}>{TELEGRAM[d.telegram.state].label}</StateBadge>}>
                <p>{TELEGRAM[d.telegram.state].detail}</p>
                {d.telegram.state !== 'not_configured' && (
                  <p>
                    {d.telegram.lastPollAt ? `Last check ${when(d.telegram.lastPollAt)}. ` : ''}
                    {d.telegram.allowlistCount !== null ? `${formatCount(d.telegram.allowlistCount)} allowed sender${d.telegram.allowlistCount === 1 ? '' : 's'}. ` : ''}
                    {d.telegram.accepted !== null ? `Since the worker started: ${formatCount(d.telegram.accepted)} accepted, ${formatCount(d.telegram.dropped ?? 0)} ignored, ${formatCount(d.telegram.skipped ?? 0)} skipped.` : ''}
                  </p>
                )}
              </Row>
              <Row label="Backup" badge={<StateBadge tone={d.backup.state === 'ok' ? 'success' : d.backup.state === 'not_reported' ? 'gray' : d.backup.state === 'failed' ? 'error' : 'warning'}>{d.backup.state === 'ok' ? 'Up to date' : d.backup.state === 'old' ? 'Out of date' : d.backup.state === 'failed' ? 'Last run failed' : 'Not reported'}</StateBadge>}>
                {d.backup.finishedAt ? (
                  <p>
                    {d.backup.state === 'failed' ? `Failed at step "${d.backup.stage}"` : 'Last successful run'} {when(d.backup.finishedAt)}
                    {d.backup.ageHours !== null ? ` (${d.backup.ageHours < 1 ? 'less than an hour' : formatAgeSeconds(d.backup.ageHours * 3600)} ago)` : ''}
                    {d.backup.check ? `, ${d.backup.check === 'deep' ? 'full' : 'structure'} check passed` : ''}.
                  </p>
                ) : (
                  <p>No backup run has been reported. Run <code className="rounded-sm bg-secondary px-1 text-xs">pnpm backup:run</code> on the host; it reports here when it finishes.</p>
                )}
                <p>Backups are local only; an off-site copy is not set up yet.</p>
              </Row>
            </List>
          </Section>

          <NotificationsForm current={d.notifications} save={saveNotifications} onSaved={onSaved} />

          <Section id="ai-heading" title="AI suggestions" icon={Stars01}>
            <List>
              <Row label="Status" badge={<StateBadge tone="gray">{d.ai.state === 'enabled' ? 'Turned on' : d.ai.state === 'disabled' ? 'Turned off' : 'Not configured'}</StateBadge>}>
                <p>No AI provider is connected yet, so no suggestions are generated. This is not something you need to set up today.</p>
              </Row>
              <Row label="Usage">
                {d.ai.generations === 0 ? <p>No AI requests recorded.</p> : (
                  <>
                    <p>{formatCount(d.ai.generations)} request{d.ai.generations === 1 ? '' : 's'}: {formatCount(d.ai.succeeded)} succeeded, {formatCount(d.ai.failed)} failed.</p>
                    <p>{d.ai.costs.length === 0 ? 'No cost recorded.' : `Cost: ${d.ai.costs.map((c) => `${c.amount} ${c.currency}`).join(', ')}.`}</p>
                  </>
                )}
              </Row>
            </List>
          </Section>

          <Section id="storage-heading" title="Storage" icon={HardDrive} description="Counted from the saved photo and video records, not by scanning the disk.">
            <List>
              <Row label="Originals">
                <p>{formatStorageBytes(d.storage.originalsBytes)} in {formatCount(d.storage.images)} photo{d.storage.images === 1 ? '' : 's'} and {formatCount(d.storage.videos)} video{d.storage.videos === 1 ? '' : 's'}.</p>
              </Row>
              <Row label="Resized copies"><p>{formatStorageBytes(d.storage.derivativesBytes)} (thumbnails and web sizes).</p></Row>
            </List>
          </Section>
        </>
      )}

      <Section id="account-heading" title="Account" icon={User01}>
        <List>
          <Row label="Signed in as"><p className="font-medium text-primary">{email}</p></Row>
          <Row label="Password"><p>Changing the password from the app is not available yet.</p></Row>
          <Row label="Session"><Button size="sm" color="secondary" iconLeading={LogOut01} onPress={onSignOut}>Sign out</Button></Row>
        </List>
      </Section>
    </div>
  )
}

function NotificationsForm({ current, save, onSaved }: { current: OperationsStatusDto['notifications']; save: (input: { enabled: boolean; chatId?: string }) => Promise<SaveNotificationsResultDto>; onSaved: () => void }) {
  const [enabled, setEnabled] = useState(current.enabled)
  const [chatId, setChatId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [saved, setSaved] = useState(false)
  const registry = useDirtyRegistry()
  const dirty = enabled !== current.enabled || chatId.trim() !== ''
  useEffect(() => {
    registry.set('settings-notifications', dirty)
    return () => registry.set('settings-notifications', false)
  }, [registry, dirty])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (saving) return
    const id = chatId.trim()
    setSaved(false)
    if (id !== '' && !CHAT_ID_RE.test(id)) return setError(messageForCode('chat_id_invalid'))
    if (enabled && id === '' && current.chatIdMasked === null) return setError(messageForCode('chat_id_required'))
    setSaving(true)
    setError(undefined)
    try {
      await save({ enabled, ...(id ? { chatId: id } : {}) })
      setChatId('')
      setSaved(true)
      onSaved()
    } catch (e) {
      setError(errorCode(e) ? messageForCode(errorCode(e)) : publicMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Section id="notifications-heading" title="Telegram notifications" icon={Bell01} description="Messages the bot sends you, for example when a photo set becomes a product. Send the bot any message first so it is allowed to write to you.">
      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4 rounded-xl border border-secondary p-4">
        <Toggle size="md" label="Send notifications" hint="Turn off to keep your chat id but stop all messages." isSelected={enabled} onChange={setEnabled} isReadOnly={saving} />
        <Input
          label="Chat id"
          name="chatId"
          value={chatId}
          onChange={(v) => { setChatId(v); setSaved(false) }}
          isReadOnly={saving}
          isInvalid={Boolean(error) && /chat id/i.test(error ?? '')}
          inputMode="numeric"
          autoComplete="off"
          placeholder={current.chatIdMasked ? `Saved ${current.chatIdMasked}` : 'For example 123456789'}
          hint={current.chatIdMasked ? `Saved id: ${current.chatIdMasked}. Leave this empty to keep it. The full id is never shown again.` : 'Your numeric Telegram chat id.'}
          wrapperClassName="sm:max-w-sm"
        />
        {error && <p role="alert" className="text-sm text-error-primary">{error}</p>}
        <div className="flex items-center gap-3">
          <Button type="submit" size="md" isLoading={saving} showTextWhileLoading>Save notification settings</Button>
          {saved && <p role="status" className="text-sm text-success-primary">Saved.</p>}
        </div>
      </form>
    </Section>
  )
}
