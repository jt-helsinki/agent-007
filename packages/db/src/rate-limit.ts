// Per-account rate-limit state (task S06). The pure policy (honour the hint, escalate, jitter, cap, decay) is `@marketplace/domain` rate-limit.ts; this file only
// keeps the small state it needs: one internal `settings` row per account, key `ratelimit.<accountId>`, value `{ until, consecutive, code, at }` (no migration:
// `settings` is the established place for small internal state, like `telegram.offset` and `orders.poll`; these keys belong to no listing and are never shown).
//
// One account's state never touches another account's row, so a limited account cannot make another wait. The write is a read-modify-write under a row lock
// (two jobs of one account that are both limited count as two in a row, in order). `clearRateLimit` runs after a success of the account.
import { and, eq, like, sql } from 'drizzle-orm'
import { nextRateLimitState, parseRateLimitState, type RateLimitCode, type RateLimitState } from '@marketplace/domain'
import type { Db, DbOrTx } from './client.ts'
import { settings } from './schema/operations.ts'

export const RATE_LIMIT_KEY_PREFIX = 'ratelimit.'
export const rateLimitKey = (accountId: string): string => `${RATE_LIMIT_KEY_PREFIX}${accountId}`

export async function readRateLimit(db: DbOrTx, workspaceId: string, accountId: string): Promise<RateLimitState | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, rateLimitKey(accountId))))
  return row ? parseRateLimitState(row.value) : null
}

/** Every stored state of the workspace, by account id (malformed rows are left out). */
export async function readRateLimits(db: DbOrTx, workspaceId: string): Promise<Map<string, RateLimitState>> {
  const rows = await db.select({ key: settings.key, value: settings.value }).from(settings).where(and(eq(settings.workspaceId, workspaceId), like(settings.key, `${RATE_LIMIT_KEY_PREFIX}%`)))
  const out = new Map<string, RateLimitState>()
  for (const row of rows) {
    const state = parseRateLimitState(row.value)
    if (state) out.set(row.key.slice(RATE_LIMIT_KEY_PREFIX.length), state)
  }
  return out
}

export type RecordRateLimitInput = {
  workspaceId: string
  accountId: string
  code: RateLimitCode
  /** The provider's `retryAfterSeconds`, if it sent one. */
  hintSeconds: number | undefined
  now?: Date
  random?: () => number
}

/** Records one more limit of the account and returns the wait the shared policy asks for (`delayMs`) and the new state. */
export async function recordRateLimit(db: Db, input: RecordRateLimitInput): Promise<{ state: RateLimitState; delayMs: number }> {
  const key = rateLimitKey(input.accountId)
  return db.transaction(async (tx) => {
    await tx.insert(settings).values({ workspaceId: input.workspaceId, key, value: {} }).onConflictDoNothing()
    const [row] = await tx.select({ value: settings.value }).from(settings).where(and(eq(settings.workspaceId, input.workspaceId), eq(settings.key, key))).for('update')
    const next = nextRateLimitState(row ? parseRateLimitState(row.value) : null, { now: input.now ?? new Date(), code: input.code, hintSeconds: input.hintSeconds, random: input.random ?? Math.random })
    await tx.update(settings).set({ value: next.state, version: sql`${settings.version} + 1` }).where(and(eq(settings.workspaceId, input.workspaceId), eq(settings.key, key)))
    return next
  })
}

/** The account answered normally: forget the state (a no-op when there is none). */
export async function clearRateLimit(db: DbOrTx, workspaceId: string, accountId: string): Promise<void> {
  await db.delete(settings).where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, rateLimitKey(accountId))))
}
