import { AlertCircle, CheckCircle, Plus, ShoppingBag01 } from '@untitledui/icons'
import { useEffect, useState } from 'react'
import { Button } from '@/components/base/buttons/button'
import { useAccountsContext, useAccountsOverview, useProvidersQuery, overviewKey } from '@/hooks/use-accounts'
import { accountMessage, callbackNotice, type AccountsCallbackSearch, type CallbackNotice } from '@/lib/accounts'
import { publicMessage } from '@/lib/messages'
import type { AccountDto } from '@/server/account-dto'
import { AddAccountDialog } from './account-add-dialog'
import { AccountCard } from './account-card'
import { ProviderCard } from './account-provider-catalog'
import { EmptyState, ErrorState, Notice, Skeleton } from './states'

/**
 * The Marketplace accounts section of Settings (task M03, docs/ui-data-contract.md). `callback` is what the OAuth redirect put in the URL; it is
 * turned into a sentence once and `onCallbackHandled` removes the parameters from the address (replace), so a reload does not repeat the message.
 */
export function AccountsSection({ callback, onCallbackHandled }: { callback: AccountsCallbackSearch | null; onCallbackHandled: () => void }) {
  const { queryClient } = useAccountsContext()
  const overview = useAccountsOverview()
  const providers = useProvidersQuery()
  const [notice, setNotice] = useState<CallbackNotice | null>(null)
  const [dialog, setDialog] = useState<{ reconnect: AccountDto | null } | null>(null)

  useEffect(() => {
    if (!callback) return
    const n = callbackNotice(callback)
    if (n) {
      setNotice(n)
      if (n.tone === 'success') void queryClient.invalidateQueries({ queryKey: overviewKey })
    }
    onCallbackHandled()
    // Runs for the parameters present at the first render of this section; the handler removes them from the address.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callback?.accounts, callback?.account])

  const vault = overview.data?.vault
  const vaultBlocked = vault && !vault.configured ? accountMessage(vault.code ?? 'vault_unconfigured') : null
  const connectBlockedReason = vaultBlocked ?? (providers.status === 'loading' ? 'the list of marketplaces is still loading.' : providers.status === 'error' || !providers.data ? 'the list of marketplaces could not be loaded.' : null)
  const accounts = overview.data?.accounts ?? []
  const addButton = (
    <Button size="md" iconLeading={Plus} onPress={() => setDialog({ reconnect: null })} isDisabled={connectBlockedReason !== null}>Add account</Button>
  )

  return (
    <section aria-labelledby="accounts-heading" className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-0.5">
          <h2 id="accounts-heading" className="flex items-center gap-2 text-md font-semibold text-primary">
            <ShoppingBag01 className="size-5 text-fg-quaternary" aria-hidden="true" />
            Marketplace accounts
          </h2>
          <p className="max-w-prose text-sm text-tertiary">Connect the marketplaces you sell on. A new connection starts turned off; you turn it on as a separate step.</p>
        </div>
        {accounts.length > 0 && <div className="shrink-0">{addButton}</div>}
      </div>

      {notice && (
        <Notice role={notice.tone === 'success' ? 'status' : 'alert'} icon={notice.tone === 'success' ? CheckCircle : undefined} tone={notice.tone === 'success' ? 'info' : 'warning'} title={notice.tone === 'success' ? 'Connected' : 'The connection was not completed'}>
          <p>{notice.text}</p>
          <Button size="sm" color="secondary" className="mt-2" onPress={() => setNotice(null)}>Dismiss</Button>
        </Notice>
      )}

      {vaultBlocked && (
        // Body text is `text-primary`: `text-error-primary` on the tinted error surface measured 4.36:1 in light mode (below 4.5). The icon and the border carry the error colour.
        <div role="alert" className="flex items-start gap-3 rounded-lg border border-error_subtle bg-error-primary p-4 text-sm text-primary">
          <AlertCircle className="mt-0.5 size-5 shrink-0 text-fg-error-primary" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-semibold">Marketplace connections are unavailable</p>
            <p>{vaultBlocked}</p>
          </div>
        </div>
      )}

      {overview.status === 'loading' ? (
        <div role="status" aria-label="Loading marketplace accounts" className="space-y-3">
          {[0, 1].map((i) => <Skeleton key={i} className="h-28 w-full" />)}
        </div>
      ) : overview.status === 'error' ? (
        <ErrorState title="Could not load the marketplace accounts" message={publicMessage(overview.error)} actions={<Button size="sm" color="secondary" onPress={() => void overview.refetch()}>Try again</Button>} />
      ) : (
        <>
          {overview.stale && (
            <Notice tone="warning" role="status" title="Showing the last known accounts">
              The latest refresh failed. {publicMessage(overview.error)}{' '}
              <Button size="sm" color="link-color" onPress={() => void overview.refetch()}>Try again</Button>
            </Notice>
          )}
          {accounts.length === 0 ? (
            <div className="rounded-xl border border-dashed border-secondary">
              <EmptyState icon={ShoppingBag01} title="No marketplace account connected yet" actions={addButton}>
                <p>Connect a marketplace to publish your products there. You choose the environment, and the new account stays turned off until you enable it.</p>
                {connectBlockedReason && <p className="mt-2 text-secondary">Connecting is unavailable: {connectBlockedReason}</p>}
              </EmptyState>
            </div>
          ) : (
            <ul className="space-y-3" aria-label="Connected marketplace accounts">
              {accounts.map((a) => (
                <AccountCard key={a.id} account={a} focus={notice?.accountId === a.id} connectBlockedReason={connectBlockedReason} onReconnect={(account) => setDialog({ reconnect: account })} />
              ))}
            </ul>
          )}
          {connectBlockedReason && accounts.length > 0 && !vaultBlocked && <p className="text-sm text-secondary">Connecting is unavailable: {connectBlockedReason}</p>}
        </>
      )}

      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-primary">Available marketplaces</h3>
        {providers.status === 'loading' ? (
          <div role="status" aria-label="Loading marketplaces" className="space-y-3"><Skeleton className="h-32 w-full" /></div>
        ) : providers.status === 'error' || !providers.data ? (
          <ErrorState title="Could not load the list of marketplaces" message={publicMessage(providers.error)} actions={<Button size="sm" color="secondary" onPress={() => void providers.refetch()}>Try again</Button>} />
        ) : providers.data.length === 0 ? (
          <p className="text-sm text-tertiary">No marketplace is available in this build.</p>
        ) : (
          <ul className="grid gap-3 lg:grid-cols-2" aria-label="Available marketplaces">
            {providers.data.map((p) => <ProviderCard key={p.key} provider={p} />)}
          </ul>
        )}
      </div>

      {dialog && providers.data && <AddAccountDialog providers={providers.data} reconnect={dialog.reconnect} onClose={() => setDialog(null)} />}
    </section>
  )
}
