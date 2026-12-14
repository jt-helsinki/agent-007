import { sql } from 'drizzle-orm'
import { getDb, mirrorClerkUser } from '@marketplace/db'

export const owner = { email: 'owner@example.com', name: 'Owner' }

/** The test identity: a person is "signed in" by a `test-session=<clerk user id>` cookie, which test/clerk-session-setup.ts presents as a Clerk session. */
export const testClerkId = (n = 1) => `user_test${String(n).padStart(12, '0')}`
export const testCookie = (clerkUserId: string) => `test-session=${clerkUserId}`

/** Creates the local user and membership exactly as a first Clerk sign-in does (`mirrorClerkUser`); the first one is the workspace owner. */
export async function signUpOwner(identity: { email: string; name: string } = owner, clerkUserId = testClerkId()) {
  const user = await mirrorClerkUser(getDb(), { clerkUserId, email: identity.email, name: identity.name })
  return { user, clerkUserId, cookie: testCookie(clerkUserId) }
}

export async function resetAuthTables() {
  await getDb().execute(sql`truncate table "user" cascade`)
}
