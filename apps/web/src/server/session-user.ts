import { ClerkMirrorError, getDb, mirrorClerkUser, schema, type Db } from '@marketplace/db'
import { eq } from 'drizzle-orm'
import { clerkIdentity, clerkProfile, type ClerkProfile, type Identity } from './clerk-identity'

export type SessionUser = { id: string; email: string; sessionId: string }

/** What `getSessionUser` needs from outside: who Clerk says is signed in, what Clerk knows about a new person, and the database. Tests give fakes. */
export type SessionDeps = {
  db: () => Db
  identity: (headers: Headers) => Promise<Identity | null>
  profile: (clerkUserId: string) => Promise<ClerkProfile | null>
}

export const clerkDeps: SessionDeps = { db: getDb, identity: () => clerkIdentity(), profile: clerkProfile }

let installed: SessionDeps = clerkDeps

/** TESTS ONLY (see test/clerk-session-setup.ts): replaces the Clerk adapters for the whole process. Refused in production, so a deployed app can only ever use Clerk. */
export function installSessionDepsForTests(deps: SessionDeps | null): void {
  if (process.env.NODE_ENV === 'production') throw new Error('session deps cannot be replaced in production')
  installed = deps ?? clerkDeps
}

/**
 * The single place that turns a request into the signed-in user (task H12, decision #158). Clerk proves who is signed in; the answer is the LOCAL user row (its
 * uuid is what every other table references). A person Clerk has not shown us before is mirrored once (`mirrorClerkUser`: a user row and a workspace membership);
 * after that the row is found by Clerk id without calling Clerk. Anyone Clerk lets in is authorised (sign-ups are closed in Clerk). Refused (null): no Clerk
 * session, a person Clerk does not know, a person without a VERIFIED primary e-mail address, or an address that belongs to a different Clerk user. No Start
 * imports, so it is unit-testable. The `headers` argument is kept for the raw routes; Clerk reads the request itself.
 */
export async function getSessionUser(headers: Headers, deps: SessionDeps = installed): Promise<SessionUser | null> {
  const identity = await deps.identity(headers)
  if (!identity) return null
  const db = deps.db()
  const [known] = await db.select({ id: schema.user.id, email: schema.user.email }).from(schema.user).where(eq(schema.user.clerkUserId, identity.userId))
  if (known) return { id: known.id, email: known.email, sessionId: identity.sessionId }
  const profile = await deps.profile(identity.userId)
  if (!profile || !profile.verified || !profile.email) return null
  try {
    const mirrored = await mirrorClerkUser(db, { clerkUserId: identity.userId, email: profile.email, name: profile.name })
    return { id: mirrored.id, email: mirrored.email, sessionId: identity.sessionId }
  } catch (error) {
    if (error instanceof ClerkMirrorError) return null
    throw error
  }
}
