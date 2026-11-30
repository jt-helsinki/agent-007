import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { SettingsView } from '@/components/screens/settings-view'
import { useSignOut } from '@/hooks/sign-out'
import { HEALTH_KEY, STATUS_KEY, useOperationsStatus } from '@/hooks/use-operations'
import { getOperationsStatus, saveNotificationSettings } from '../../server/operations'

const authed = getRouteApi('/_authed')

// Settings and operations (task OPS02): status of the worker, Telegram and the backup, the notification setting, AI usage, storage, account.
export const Route = createFileRoute('/_authed/settings')({
  head: () => ({ meta: [{ title: 'Settings · Marketplace Manager' }] }),
  component: Settings,
})

function Settings() {
  const { session } = Route.useRouteContext()
  const { user } = authed.useRouteContext()
  const { workspace } = authed.useLoaderData()
  const signOut = useSignOut()
  const query = useOperationsStatus(session.queryClient, () => getOperationsStatus())
  return (
    <SettingsView
      state={{ status: query.isPending ? 'loading' : query.isError ? 'error' : 'ready', data: query.data, error: query.error, refetch: query.refetch }}
      email={user.email}
      timeZone={workspace.timezone}
      saveNotifications={(input) => saveNotificationSettings({ data: input })}
      onSaved={() => {
        void session.queryClient.invalidateQueries({ queryKey: STATUS_KEY })
        void session.queryClient.invalidateQueries({ queryKey: HEALTH_KEY })
      }}
      onSignOut={signOut}
    />
  )
}
