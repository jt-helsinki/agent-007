// The ONLY place that talks to Clerk on the server (task H12, decision #158): two thin adapters, so everything else (session-user.ts) is plain code that tests
// drive with fakes. Clerk verifies the session itself (`auth()` reads the request through `clerkMiddleware` in src/start.ts); a Clerk session is a short-lived
// signed token, so a revoked or banned user stays signed in here for at most the token lifetime (about a minute). Nothing here logs or returns a token.
import { auth, clerkClient } from '@clerk/tanstack-react-start/server'

export type Identity = { userId: string; sessionId: string }
export type ClerkProfile = { email: string | null; verified: boolean; name: string | null }

/** Who is signed in on this request, or null. */
export async function clerkIdentity(): Promise<Identity | null> {
  const state = await auth()
  if (!state.isAuthenticated || !state.userId || !state.sessionId) return null
  return { userId: state.userId, sessionId: state.sessionId }
}

/**
 * The person's PRIMARY e-mail address and whether Clerk has verified it. Called once, the first time a Clerk user is seen (the local row is found by Clerk id
 * afterwards). Null when Clerk does not know the user.
 */
export async function clerkProfile(clerkUserId: string): Promise<ClerkProfile | null> {
  let found
  try {
    found = await clerkClient().users.getUser(clerkUserId)
  } catch (error) {
    if ((error as { status?: number }).status === 404) return null
    throw error
  }
  const primary = found.emailAddresses.find((address) => address.id === found.primaryEmailAddressId)
  const name = [found.firstName, found.lastName].filter(Boolean).join(' ') || found.username || null
  return { email: primary?.emailAddress ?? null, verified: primary?.verification?.status === 'verified', name }
}
