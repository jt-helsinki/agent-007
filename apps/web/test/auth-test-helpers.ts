import { sql } from 'drizzle-orm'
import { createAuth } from '../src/auth'
import { getDb } from '../src/db/client'

export const owner = { email: 'owner@example.com', name: 'Owner', password: 'correct horse battery' }

/** Sign-up-enabled instance for test setup only (src code never builds one at module level). */
export const bootstrapAuth = createAuth({ allowSignUp: true })

export async function resetAuthTables() {
  await getDb().execute(sql`truncate table "user", session, account, verification cascade`)
}

/** Returns the `name=value` cookie pair and the full Set-Cookie line of the session cookie. */
export function sessionCookie(response: Response) {
  const raw = response.headers.getSetCookie().find((c) => /session_token=/.test(c)) ?? ''
  return { raw, pair: raw.split(';')[0] ?? '' }
}

let ipCounter = 0
/** A client IP no other test uses, so the in-memory rate limiter (shared per process) never couples tests. */
export function uniqueIp() {
  ipCounter += 1
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`
}
