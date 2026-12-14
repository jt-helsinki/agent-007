// Test setup for EVERY web test file (task H12, decision #158). Production identifies people through Clerk (src/server/clerk-identity.ts), which tests cannot reach.
// The existing route and server tests sign in with a Better Auth cookie (test/auth-test-helpers.ts), so this installs an identity provider that reads THAT session and
// presents it as a Clerk user: the legacy user gets a synthetic Clerk id once, then the real getSessionUser path (database lookup by Clerk id) runs. Better Auth is
// removed by task H13; these tests then move to the fakes used in test/session-user.test.ts.
import { and, eq, isNull } from 'drizzle-orm'
import { getDb, schema } from '@marketplace/db'
import { installSessionDepsForTests, type SessionDeps } from '../src/server/session-user'

const legacyClerkId = (userId: string) => `user_legacy${userId.replaceAll('-', '').slice(0, 24)}`

const legacy: SessionDeps = {
  db: getDb,
  identity: async (headers) => {
    if (!headers.get('cookie')) return null
    const { auth } = await import('../src/auth')
    const found = await auth.api.getSession({ headers })
    if (!found) return null
    const clerkUserId = legacyClerkId(found.user.id)
    await getDb().update(schema.user).set({ clerkUserId }).where(and(eq(schema.user.id, found.user.id), isNull(schema.user.clerkUserId)))
    return { userId: clerkUserId, sessionId: found.session.id }
  },
  profile: async () => null,
}

installSessionDepsForTests(legacy)
