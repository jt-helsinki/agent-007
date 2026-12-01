import { useEffect, useState } from 'react'
import { Checkbox } from '@/components/base/checkbox/checkbox'
import { useAccountsContext, usePatchAccount } from '@/hooks/use-accounts'
import { accountMessage, environmentWord } from '@/lib/accounts'
import { formatCount } from '@/lib/format'
import { errorCode, publicMessage } from '@/lib/messages'
import type { AccountDto } from '@/server/account-dto'
import { ConfirmDialog } from './confirm-dialog'

/**
 * Disconnect revokes the sign-in LOCALLY. The dialog says plainly what it does not do (listings stay live and are not delisted) and the confirm
 * button stays unavailable until the owner ticks the acknowledgement, which is also what the server requires and records.
 */
export function AccountDisconnectDialog({ account, isOpen, onOpenChange, onDone }: { account: AccountDto; isOpen: boolean; onOpenChange: (open: boolean) => void; onDone: (text: string) => void }) {
  const { api } = useAccountsContext()
  const patch = usePatchAccount()
  const [ack, setAck] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  useEffect(() => {
    if (!isOpen) {
      setAck(false)
      setError(undefined)
    }
  }, [isOpen])
  const n = account.remoteListingCount
  const provider = account.providerName ?? account.providerKey

  async function confirm() {
    if (!ack || busy) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await api.disconnect({ accountId: account.id, expectedVersion: account.version, acknowledgeRemoteListingsRemain: true })
      if (result.ok) {
        patch(result.account)
        onOpenChange(false)
        onDone(`${account.label} is disconnected. Its listings were not ended.`)
      } else if (result.code === 'version_conflict') {
        // The latest values (the listing count may have changed) replace what the dialog says; the owner has to agree again.
        patch(result.latest)
        setAck(false)
        setError(accountMessage('version_conflict'))
      } else {
        setError(accountMessage(result.code))
      }
    } catch (e) {
      setError(errorCode(e) ? accountMessage(errorCode(e)) : publicMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ConfirmDialog
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={`Disconnect ${account.label}?`}
      confirmLabel="Disconnect account"
      destructive
      isBusy={busy}
      confirmDisabled={!ack}
      confirmHelp={ack ? undefined : 'Tick the box above to confirm that you understand.'}
      onConfirm={() => void confirm()}
      error={error}
    >
      <p>
        This removes the saved sign-in for this {environmentWord(account.environment)} {provider} account and turns off every write to it. The app can no longer publish, update or end listings there.
      </p>
      <p className="font-semibold text-primary">
        {n === 0
          ? 'No listings are recorded as live on this marketplace.'
          : `${formatCount(n)} listing${n === 1 ? ' is' : 's are'} possibly still live on ${provider}.`}{' '}
        Disconnecting does not end or delist them: they stay on the marketplace, and you must end them there yourself.
      </p>
      <p>You can reconnect the same account later and keep its listings.</p>
      <Checkbox size="md" isSelected={ack} onChange={setAck} isDisabled={busy} label="I understand that active listings remain on the marketplace and are not delisted." />
    </ConfirmDialog>
  )
}
