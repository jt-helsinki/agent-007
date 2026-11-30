import { createFileRoute, Outlet, redirect } from '@tanstack/react-router'
import { useState } from 'react'
import { AppShell } from '@/components/app/app-shell'
import { ConfirmDialog } from '@/components/app/confirm-dialog'
import { ErrorState } from '@/components/app/states'
import { Button } from '@/components/base/buttons/button'
import { SignOutContext } from '@/hooks/sign-out'
import { useHealth } from '@/hooks/use-operations'
import { DirtyRegistryProvider, useDirtyRegistry } from '@/hooks/dirty-registry'
import { clearProductsSearch } from '@/lib/list-memory'
import { publicMessage } from '@/lib/messages'
import { getSession, getSetupState } from '../server/auth.fns'
import { getHealth } from '../server/operations'
import { getWorkspaceInfo } from '../server/products'

// Layout of every signed-in screen. The guard is UX only: each server function enforces authorization itself (requireAuth).
export const Route = createFileRoute('/_authed')({
  ssr: false,
  beforeLoad: async () => {
    if ((await getSetupState()).needsSetup) throw redirect({ to: '/setup' })
    const session = await getSession()
    if (!session) throw redirect({ to: '/login' })
    return { user: session.user }
  },
  loader: async () => ({ workspace: await getWorkspaceInfo() }),
  errorComponent: ({ error, reset }) => (
    <main id="main" className="mx-auto max-w-xl p-6">
      <ErrorState title="Could not load the workspace" message={publicMessage(error)} actions={<Button size="sm" color="secondary" onPress={reset}>Try again</Button>} />
    </main>
  ),
  component: () => (
    <DirtyRegistryProvider>
      <AuthedLayout />
    </DirtyRegistryProvider>
  ),
})

function AuthedLayout() {
  const { user, session } = Route.useRouteContext()
  const { workspace } = Route.useLoaderData()
  const registry = useDirtyRegistry()
  const health = useHealth(session.queryClient, () => getHealth())
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)

  // Order matters: unsaved work is checked BEFORE anything is disposed, and the session is ended on the server BEFORE the client data is
  // dropped. If the server refuses, the owner stays signed in on the same page with the work intact.
  async function performSignOut() {
    setBusy(true)
    setError(undefined)
    try {
      const response = await fetch('/api/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      if (!response.ok) throw new Error('sign_out_failed')
      registry.discard() // no second prompt (beforeunload) for work the owner chose to drop
      clearProductsSearch()
      await session.dispose()
      window.location.assign('/login')
    } catch {
      setError('Could not sign out. You are still signed in. Check the connection and try again.')
      setConfirming(false)
    } finally {
      setBusy(false)
    }
  }

  function requestSignOut() {
    if (registry.isDirty()) setConfirming(true)
    else void performSignOut()
  }

  return (
    <AppShell workspaceName={workspace.name} email={user.email} onSignOut={requestSignOut} signOutError={error} attention={health.data?.reasons}>
      <SignOutContext.Provider value={requestSignOut}>
        <Outlet />
      </SignOutContext.Provider>
      <ConfirmDialog isOpen={confirming} onOpenChange={setConfirming} title="Sign out and discard changes?" confirmLabel="Sign out and discard" destructive isBusy={busy} onConfirm={() => void performSignOut()}>
        <p>You have unsaved changes (an edited form or a photo or video still uploading). Signing out discards them.</p>
      </ConfirmDialog>
    </AppShell>
  )
}
