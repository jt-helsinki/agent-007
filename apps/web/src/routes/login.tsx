import { createFileRoute, redirect } from '@tanstack/react-router'
import { useEffect, useState, type FormEvent } from 'react'
import { Button } from '@/components/base/buttons/button'
import { TextField } from '@/components/text-field'
import { getSession, getSetupState } from '../server/auth.fns'

export const Route = createFileRoute('/login')({
  beforeLoad: async () => {
    if ((await getSetupState()).needsSetup) throw redirect({ to: '/setup' })
    if (await getSession()) throw redirect({ to: '/' })
  },
  component: LoginPage,
})

function LoginPage() {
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
      const response = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      if (response.ok) {
        // Full page load on purpose: it discards any client-side data from a previous session.
        window.location.assign('/')
        return
      }
      setError(response.status === 429 ? 'Too many attempts. Wait a little and try again.' : 'Incorrect email or password.')
    } catch {
      setError('Could not reach the server. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="mx-auto max-w-sm space-y-4 p-6">
      <h1 className="text-display-xs font-semibold">Sign in</h1>
      <form method="post" onSubmit={submit} className="space-y-4">
        <TextField label="Email" name="email" type="email" autoComplete="username" value={email} onChange={setEmail} />
        <TextField
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={setPassword}
          error={error}
        />
        <Button type="submit" size="md" isDisabled={busy || !hydrated}>
          Sign in
        </Button>
      </form>
    </main>
  )
}
