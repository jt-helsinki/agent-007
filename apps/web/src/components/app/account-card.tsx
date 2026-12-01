import { ChevronDown, ChevronUp, RefreshCw01 } from '@untitledui/icons'
import { useEffect, useId, useRef, useState } from 'react'
import { Button } from '@/components/base/buttons/button'
import { useAccountsContext, usePatchAccount } from '@/hooks/use-accounts'
import { accountMessage, enableBlockText, healthDisplay, healthReasonText, HEALTH_POLL_MAX, HEALTH_POLL_MAX_FAILURES, HEALTH_POLL_MS, modeLabel, operationLabels } from '@/lib/accounts'
import { formatCount, formatDateTime } from '@/lib/format'
import { errorCode, publicMessage } from '@/lib/messages'
import type { AccountDto } from '@/server/account-dto'
import { AccountDisconnectDialog } from './account-disconnect-dialog'
import { ConnectionBadge, EnvironmentBadge, HealthBadge } from './account-badges'
import { Notice } from './states'

type Check = { phase: 'idle' | 'queueing' | 'waiting' | 'done' | 'gave_up' | 'failed'; baseline: string | null }

/**
 * "Check connection" queues a worker job; the result is the account's `lastCheckedAt` moving. Nothing is assumed: the card says "queued" until
 * the server shows a newer check, polls at a bounded interval (at most HEALTH_POLL_MAX reads, HEALTH_POLL_MAX_FAILURES failures in a row), and
 * stops when the card unmounts.
 */
function useHealthCheck(account: AccountDto) {
  const { api, pollMs = HEALTH_POLL_MS } = useAccountsContext()
  const patch = usePatchAccount()
  const [check, setCheck] = useState<Check>({ phase: 'idle', baseline: null })
  const [error, setError] = useState<string | undefined>()

  useEffect(() => {
    if (check.phase !== 'waiting') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let polls = 0
    let failures = 0
    const tick = async () => {
      polls += 1
      try {
        const latest = await api.account(account.id)
        failures = 0
        if (cancelled) return
        if (latest.lastCheckedAt !== check.baseline) {
          patch(latest)
          setCheck({ phase: 'done', baseline: latest.lastCheckedAt })
          return
        }
      } catch {
        failures += 1
        if (cancelled) return
        if (failures >= HEALTH_POLL_MAX_FAILURES) return setCheck({ phase: 'failed', baseline: check.baseline })
      }
      if (polls >= HEALTH_POLL_MAX) return setCheck({ phase: 'gave_up', baseline: check.baseline })
      timer = setTimeout(() => void tick(), pollMs)
    }
    timer = setTimeout(() => void tick(), pollMs)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [check.phase, check.baseline, account.id, api, patch, pollMs])

  // The list refreshed on its own and shows a newer check: that is the answer too.
  useEffect(() => {
    if (check.phase === 'waiting' && account.lastCheckedAt !== check.baseline) setCheck({ phase: 'done', baseline: account.lastCheckedAt })
  }, [account.lastCheckedAt, check.phase, check.baseline])

  async function start() {
    if (check.phase === 'queueing' || check.phase === 'waiting') return
    setError(undefined)
    setCheck({ phase: 'queueing', baseline: account.lastCheckedAt })
    try {
      await api.checkHealth(account.id)
      setCheck({ phase: 'waiting', baseline: account.lastCheckedAt })
    } catch (e) {
      setCheck({ phase: 'idle', baseline: null })
      setError(errorCode(e) ? accountMessage(errorCode(e)) : publicMessage(e))
    }
  }
  return { check, error, start }
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-4">
      <dt className="text-sm font-medium text-secondary sm:w-48 sm:shrink-0">{label}</dt>
      <dd className="min-w-0 text-sm text-tertiary [overflow-wrap:anywhere]">{children}</dd>
    </div>
  )
}

export function AccountCard({ account, focus, connectBlockedReason, onReconnect }: { account: AccountDto; /** Move focus to this card (the account that was just connected). */ focus?: boolean; /** Why connecting is unavailable (the vault), or null. */ connectBlockedReason: string | null; onReconnect: (account: AccountDto) => void }) {
  const { api, timeZone } = useAccountsContext()
  const patch = usePatchAccount()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'ok' | 'error' | 'conflict'; text: string } | null>(null)
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const { check, error: checkError, start } = useHealthCheck(account)
  const detailsId = useId()
  useEffect(() => {
    if (focus) headingRef.current?.focus()
  }, [focus])
  const blockId = useId()
  const name = account.label

  const when = (iso: string | null, empty = 'Never') => (iso ? formatDateTime(iso, undefined, timeZone) : empty)
  const health = healthDisplay(account.health)
  const reason = healthReasonText(account.healthReason)
  const blocked = enableBlockText(account.enableBlockedBy)
  const needsReconnect = account.connection === 'reauth_required' || account.connection === 'disconnected'
  const canDisconnect = account.connection !== 'disconnected'
  const providerLabel = account.providerName ?? account.providerKey
  const scopeCount = account.scopes.granted.length
  const operations = operationLabels(account.capabilities.operations.filter((o) => !o.startsWith('auth.')))

  async function toggle() {
    if (busy) return
    const enable = !account.enabled
    setBusy(true)
    setMessage(null)
    try {
      const result = await api.setEnabled({ accountId: account.id, enabled: enable, expectedVersion: account.version })
      if (result.ok) {
        patch(result.account)
        setMessage({ tone: 'ok', text: `${name} is now ${enable ? 'turned on' : 'turned off'}.` })
      } else if (result.code === 'version_conflict') {
        patch(result.latest)
        setMessage({ tone: 'conflict', text: accountMessage('version_conflict') })
      } else {
        setMessage({ tone: 'error', text: accountMessage(result.code) })
        void api.account(account.id).then(patch, () => undefined)
      }
    } catch (e) {
      setMessage({ tone: 'error', text: errorCode(e) ? accountMessage(errorCode(e)) : publicMessage(e) })
    } finally {
      setBusy(false)
    }
  }

  async function reload() {
    setBusy(true)
    try {
      patch(await api.account(account.id))
      setMessage({ tone: 'ok', text: 'Reloaded the latest values.' })
    } catch (e) {
      setMessage({ tone: 'error', text: errorCode(e) ? accountMessage(errorCode(e)) : publicMessage(e) })
    } finally {
      setBusy(false)
    }
  }

  const checking = check.phase === 'queueing' || check.phase === 'waiting'
  const checkStatus =
    check.phase === 'waiting' ? 'Check queued. Waiting for the result.'
    : check.phase === 'done' ? `Check finished: ${health.label.toLowerCase()}${reason ? `. ${reason}` : '.'}`
    : check.phase === 'gave_up' ? 'The check is still queued. Reload the page later to see the result; the worker may be busy or stopped.'
    : check.phase === 'failed' ? 'Could not read the result of the check. Reload the page to see it.'
    : ''

  return (
    <li className="rounded-xl border border-secondary bg-primary p-4 shadow-xs" data-account-id={account.id}>
      <article aria-labelledby={`${detailsId}-name`} className="space-y-3">
        <div className="space-y-2">
          <div className="min-w-0 space-y-0.5">
            <h3 id={`${detailsId}-name`} ref={headingRef} tabIndex={-1} className="text-md font-semibold text-primary outline-focus-ring [overflow-wrap:anywhere]">{account.label}</h3>
            <p className="text-sm text-tertiary [overflow-wrap:anywhere]">{providerLabel}{account.region ? ` · region ${account.region}` : ''}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <EnvironmentBadge environment={account.environment} />
            <ConnectionBadge state={account.connection} />
            <HealthBadge health={account.health} />
          </div>
          {reason && <p className="text-sm text-secondary">{reason}</p>}
          <p className="text-sm text-tertiary">
            Last checked: {when(account.lastCheckedAt)}. {formatCount(account.listingCount)} listing{account.listingCount === 1 ? '' : 's'}, {formatCount(account.remoteListingCount)} possibly live on the marketplace.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button size="sm" color={account.enabled ? 'secondary' : 'primary'} aria-label={`${account.enabled ? 'Turn off' : 'Turn on'} ${name}`} onPress={() => void toggle()} isDisabled={!account.enabled && blocked !== null} isLoading={busy} showTextWhileLoading aria-describedby={!account.enabled && blocked ? blockId : undefined}>
            {account.enabled ? 'Turn off' : 'Turn on'}
          </Button>
          <Button size="sm" color="secondary" iconLeading={RefreshCw01} aria-label={`Check connection for ${name}`} onPress={() => void start()} isDisabled={checking || account.connection === 'disconnected'} isLoading={checking} showTextWhileLoading>
            Check connection
          </Button>
          {needsReconnect && (
            <Button size="sm" color={account.connection === 'reauth_required' ? 'primary' : 'secondary'} aria-label={`Reconnect ${name}`} onPress={() => onReconnect(account)} isDisabled={connectBlockedReason !== null}>
              Reconnect
            </Button>
          )}
          {canDisconnect && (
            <Button size="sm" color="secondary-destructive" aria-label={`Disconnect ${name}`} onPress={() => setConfirmDisconnect(true)}>
              Disconnect
            </Button>
          )}
          <Button size="sm" color="tertiary" aria-label={`${open ? 'Hide' : 'Show'} details of ${name}`} iconTrailing={open ? ChevronUp : ChevronDown} onPress={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={detailsId}>
            {open ? 'Hide details' : 'Show details'}
          </Button>
        </div>
        {!account.enabled && blocked && <p id={blockId} className="text-sm text-secondary">{blocked}</p>}
        {needsReconnect && connectBlockedReason && <p className="text-sm text-secondary">Reconnecting is unavailable: {connectBlockedReason}</p>}
        {account.enabled && account.environment === 'production' && <p className="text-sm text-tertiary">This is a live account: it can publish real listings.</p>}
        {!account.enabled && !blocked && account.environment === 'production' && <p className="text-sm text-tertiary">Turning this live account on lets the app publish real listings to it.</p>}

        <div aria-live="polite" className="empty:hidden text-sm text-secondary">{checkStatus}</div>
        {checkError && <p role="alert" className="text-sm text-error-primary">{checkError}</p>}
        {message?.tone === 'ok' && <p role="status" className="text-sm text-success-primary">{message.text}</p>}
        {message?.tone === 'error' && <p role="alert" className="text-sm text-error-primary">{message.text}</p>}
        {message?.tone === 'conflict' && (
          <Notice tone="warning" role="alert" title="This account changed elsewhere">
            <p>{message.text}</p>
            <Button size="sm" color="secondary" className="mt-2" onPress={() => void reload()} isLoading={busy} showTextWhileLoading>Reload latest values</Button>
          </Notice>
        )}

        {open && (
          <dl id={detailsId} className="space-y-2 border-t border-secondary pt-3">
            <Fact label="Last successful check">{when(account.lastSuccessfulCheckAt)}</Fact>
            <Fact label="Connected">{when(account.connectedAt, 'Not connected')}</Fact>
            {account.disconnectedAt && <Fact label="Disconnected">{when(account.disconnectedAt)}</Fact>}
            <Fact label="Sign-in expires">{account.accessExpiresAt ? when(account.accessExpiresAt) : 'Not reported'}</Fact>
            <Fact label="Permissions">
              {scopeCount} of {account.scopes.requested.length} requested granted.
              {account.scopes.missing.length > 0 ? ` Missing: ${account.scopes.missing.join(', ')}.` : ''}
              {account.scopes.granted.length > 0 && <span className="block">Granted: {account.scopes.granted.join(', ')}.</span>}
            </Fact>
            <Fact label="What it can do">
              {account.capabilities.known ? (
                <>
                  {operations.length > 0 ? operations.join(', ') : 'No listing operations declared'}.
                  <span className="block">
                    Listing modes: {account.capabilities.listingModes.length > 0 ? account.capabilities.listingModes.map(modeLabel).join(', ') : 'none declared'}. Stock updates: {account.capabilities.inventoryUpdate ? 'yes' : 'no'}.
                    {' '}Safe repeat of a publish: {account.capabilities.nativeIdempotency ? 'the marketplace supports it' : 'handled by this app'}.
                    {account.capabilities.providerVersion ? ` Adapter version ${account.capabilities.providerVersion}.` : ''}
                  </span>
                </>
              ) : (
                <>Unknown: no copy of what this marketplace supports is stored, so the listing matrix will say the manifest is unavailable. Reconnecting stores one.</>
              )}
            </Fact>
            <Fact label="Listings">
              {formatCount(account.listingCount)} in total, {formatCount(account.remoteListingCount)} that may still be live on the marketplace.
            </Fact>
          </dl>
        )}
      </article>

      <AccountDisconnectDialog
        account={account}
        isOpen={confirmDisconnect}
        onOpenChange={setConfirmDisconnect}
        onDone={(text) => {
          setMessage({ tone: 'ok', text })
          requestAnimationFrame(() => headingRef.current?.focus())
        }}
      />
    </li>
  )
}
