import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'
import { AccountsSection } from '@/components/app/accounts-section'
import { SettingsView } from '@/components/screens/settings-view'
import { AccountsProvider } from '@/hooks/use-accounts'
import { useSignOut } from '@/hooks/sign-out'
import { HEALTH_KEY, STATUS_KEY, useOperationsStatus } from '@/hooks/use-operations'
import { browserAccountsApi } from '@/lib/accounts-api.browser'
import { parseCallbackSearch } from '@/lib/accounts'
import { getOperationsStatus, saveNotificationSettings } from '../../server/operations'

const authed = getRouteApi('/_authed')

// Settings and operations (task OPS02) and Marketplace accounts (task M03). The OAuth callback redirects here with `?accounts=<code>` (and
// `&account=<id>` after a success); the section turns them into a message and this route removes them from the address (replace).
export const Route = createFileRoute('/_authed/settings')({
  validateSearch: (raw: Record<string, unknown>) => parseCallbackSearch(raw),
  head: () => ({ meta: [{ title: 'Settings · Marketplace Manager' }] }),
  component: Settings,
})

function Settings() {
  const { session } = Route.useRouteContext()
  const { user } = authed.useRouteContext()
  const { workspace } = authed.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const signOut = useSignOut()
  const query = useOperationsStatus(session.queryClient, () => getOperationsStatus())
  const accountsValue = useMemo(() => ({ api: browserAccountsApi, queryClient: session.queryClient, timeZone: workspace.timezone }), [session.queryClient, workspace.timezone])
  const callback = search.accounts ? search : null
  const clearCallback = useCallback(() => void navigate({ search: {}, replace: true }), [navigate])
  return (
    <SettingsView
      state={{ status: query.isPending ? 'loading' : query.isError ? 'error' : 'ready', data: query.data, error: query.error, refetch: query.refetch }}
      email={user.email}
      timeZone={workspace.timezone}
      accounts={
        <AccountsProvider value={accountsValue}>
          <AccountsSection callback={callback} onCallbackHandled={clearCallback} />
        </AccountsProvider>
      }
      saveNotifications={(input) => saveNotificationSettings({ data: input })}
      onSaved={() => {
        void session.queryClient.invalidateQueries({ queryKey: STATUS_KEY })
        void session.queryClient.invalidateQueries({ queryKey: HEALTH_KEY })
      }}
      onSignOut={signOut}
    />
  )
}
