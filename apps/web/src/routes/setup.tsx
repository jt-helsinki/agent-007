import { createFileRoute, redirect } from '@tanstack/react-router'
import { useEffect, useState, type FormEvent } from 'react'
import { Button } from '@/components/base/buttons/button'
import { TextField } from '@/components/text-field'
import { getSetupState, setupOwner } from '../server/auth.fns'

// First-run owner creation (decision #75). Works only while no owner exists; afterwards it redirects to /login.
export const Route = createFileRoute('/setup')({
  beforeLoad: async () => {
    if (!(await getSetupState()).needsSetup) throw redirect({ to: '/login' })
  },
  component: SetupPage,
})

function SetupPage() {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  // Until hydration the form has no submit handler: a native submit would put the credentials in the URL.
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => setHydrated(true), [])

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      await setupOwner({ data: { name, email, password } })
      window.location.assign('/')
    } catch {
      setError('Setup could not be completed. Check the details (password: 15 to 128 characters, not a common password). If an owner already exists, sign in instead.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="mx-auto max-w-sm space-y-4 p-6">
      <h1 className="text-display-xs font-semibold">Create the owner account</h1>
      <p className="text-tertiary text-sm">This page works once, before the first owner exists. There is no public sign-up.</p>
      <form method="post" onSubmit={submit} className="space-y-4">
        <TextField label="Name" name="name" autoComplete="name" value={name} onChange={setName} maxLength={100} />
        <TextField label="Email" name="email" type="email" autoComplete="username" value={email} onChange={setEmail} />
        <TextField
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={setPassword}
          minLength={15}
          maxLength={128}
          hint="At least 15 characters."
          error={error}
        />
        <Button type="submit" size="md" isDisabled={busy || !hydrated}>
          Create owner
        </Button>
      </form>
    </main>
  )
}
