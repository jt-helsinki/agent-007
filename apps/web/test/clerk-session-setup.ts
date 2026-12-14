// Test setup for EVERY web test file (decision #158). Production identifies people through Clerk (src/server/clerk-identity.ts), which tests cannot reach, so this installs
// an identity provider that reads a `test-session=<clerk user id>` cookie (test/auth-test-helpers.ts) and presents it as a Clerk session. The real getSessionUser path
// (database lookup by Clerk id) still runs. A cookie for an id that has no local row falls through to the profile step, which has no Clerk to ask: null.
import { getDb } from '@marketplace/db'
import { installSessionDepsForTests, type SessionDeps } from '../src/server/session-user'

const testDeps: SessionDeps = {
  db: getDb,
  identity: async (headers) => {
    const match = /(?:^|;\s*)test-session=(user_[A-Za-z0-9]+)/.exec(headers.get('cookie') ?? '')
    return match ? { userId: match[1]!, sessionId: `session_${match[1]}` } : null
  },
  profile: async () => null,
}

installSessionDepsForTests(testDeps)
