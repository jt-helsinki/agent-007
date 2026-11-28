import { getDb, schema } from '@marketplace/db'
import { auth } from '../auth'
import { eq } from 'drizzle-orm'

/** Sessions slide for 7 days (see src/auth.ts) but never live longer than this from their creation. */
export const ABSOLUTE_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000

export type SessionUser = { id: string; email: string; sessionId: string }

/**
 * The single place that turns request headers into the signed-in owner. Reads the session from the database
 * (cookie signature, expiry and revocation are checked by Better Auth), then enforces the absolute lifetime:
 * a session older than 30 days is deleted and refused. No Start imports, so it is unit-testable.
 */
export async function getSessionUser(headers: Headers): Promise<SessionUser | null> {
  const found = await auth.api.getSession({ headers })
  if (!found) return null
  if (Date.now() - new Date(found.session.createdAt).getTime() > ABSOLUTE_SESSION_LIFETIME_MS) {
    await getDb().delete(schema.session).where(eq(schema.session.id, found.session.id))
    return null
  }
  return { id: found.user.id, email: found.user.email, sessionId: found.session.id }
}
