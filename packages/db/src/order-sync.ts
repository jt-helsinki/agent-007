// The durable order-poll cursor (task S01, docs/architecture.md section 7 "Per account, poll orders with overlap and deduplication ... durable cursors
// advanced only after successful persistence"). One `sync_cursors` row per account and type `orders.poll`; the JSON state in `cursor_value` and its
// rules are pure and live in @marketplace/domain (`orders.ts`). This file is the storage: claim, save (fenced), release.
//
// ONE POLLER PER ACCOUNT: `claimOrdersPoll` takes a lease inside the row's own state (a claim token with a time, `POLL_LEASE_MS`), under a row lock,
// so two concurrent pollers get exactly one winner whatever process they run in. A claim older than its lease (a crashed poller) is taken over.
// EVERY later write is fenced on the token: a poller that lost its lease can no longer move the cursor (it may still have stored orders, which is
// harmless: ingestion is idempotent).
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { DEFAULT_OVERLAP_SECONDS, ORDERS_CURSOR_TYPE, POLL_LEASE_MS, claimHeld, parseCursorState, serializeCursorState, type OrdersCursorState } from '@marketplace/domain'
import type { Db } from './client.ts'
import { marketplaceAccounts, syncCursors } from './schema/index.ts'

export type PollClaim = {
  readonly workspaceId: string
  readonly accountId: string
  readonly token: string
  readonly state: OrdersCursorState
  readonly overlapSeconds: number
  readonly connectedAt: Date | null
}

/** The stored cursor of an account (read only; no claim). Null when none exists yet. */
export async function readOrdersCursor(db: Db, workspaceId: string, accountId: string): Promise<{ state: OrdersCursorState; overlapSeconds: number; lastSyncedAt: Date | null; version: number } | null> {
  const [row] = await db.select().from(syncCursors).where(and(eq(syncCursors.workspaceId, workspaceId), eq(syncCursors.accountId, accountId), eq(syncCursors.cursorType, ORDERS_CURSOR_TYPE)))
  return row ? { state: parseCursorState(row.cursorValue), overlapSeconds: row.overlapSeconds, lastSyncedAt: row.lastSyncedAt, version: row.version } : null
}

/**
 * Takes the poll of one account, or returns null when another poller holds it (or the account is unknown here). Creates the cursor row on first use
 * (`overlap_seconds` defaults to `DEFAULT_OVERLAP_SECONDS`; it can be tuned per account in the row).
 */
export async function claimOrdersPoll(db: Db, input: { workspaceId: string; accountId: string; now: Date; token?: string }): Promise<PollClaim | null> {
  return db.transaction(async (tx) => {
    const [account] = await tx.select({ id: marketplaceAccounts.id, connectedAt: marketplaceAccounts.connectedAt }).from(marketplaceAccounts)
      .where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId)))
    if (!account) return null
    await tx.insert(syncCursors).values({ workspaceId: input.workspaceId, accountId: input.accountId, cursorType: ORDERS_CURSOR_TYPE, overlapSeconds: DEFAULT_OVERLAP_SECONDS }).onConflictDoNothing()
    const [row] = await tx.select().from(syncCursors)
      .where(and(eq(syncCursors.workspaceId, input.workspaceId), eq(syncCursors.accountId, input.accountId), eq(syncCursors.cursorType, ORDERS_CURSOR_TYPE))).for('update')
    if (!row) return null
    const state = parseCursorState(row.cursorValue)
    if (claimHeld(state.claim, input.now.getTime(), POLL_LEASE_MS)) return null
    const token = input.token ?? randomUUID()
    const claimed: OrdersCursorState = { ...state, claim: { token, at: input.now.toISOString() } }
    await tx.update(syncCursors).set({ cursorValue: serializeCursorState(claimed), version: sql`${syncCursors.version} + 1` }).where(eq(syncCursors.id, row.id))
    return { workspaceId: input.workspaceId, accountId: input.accountId, token, state: claimed, overlapSeconds: row.overlapSeconds, connectedAt: account.connectedAt }
  })
}

/**
 * Writes the new scan state, ONLY after the page it describes was stored, and renews the lease. `complete` marks a finished scan (`last_synced_at`).
 * Returns false when the claim is no longer ours (lease expired and taken over): the caller stops.
 */
export async function saveOrdersScan(db: Db, claim: PollClaim, patch: { watermark: string | null; scan: OrdersCursorState['scan'] }, options: { now: Date; complete: boolean }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(syncCursors)
      .where(and(eq(syncCursors.workspaceId, claim.workspaceId), eq(syncCursors.accountId, claim.accountId), eq(syncCursors.cursorType, ORDERS_CURSOR_TYPE))).for('update')
    if (!row) return false
    const stored = parseCursorState(row.cursorValue)
    if (stored.claim?.token !== claim.token) return false
    const next: OrdersCursorState = { watermark: patch.watermark, scan: patch.scan, claim: { token: claim.token, at: options.now.toISOString() } }
    await tx.update(syncCursors).set({
      cursorValue: serializeCursorState(next), version: sql`${syncCursors.version} + 1`,
      ...(options.complete ? { lastSyncedAt: options.now } : {}),
    }).where(eq(syncCursors.id, row.id))
    return true
  })
}

/** Drops the lease (keeps the scan state). A no-op when the claim is not ours any more. */
export async function releaseOrdersPoll(db: Db, claim: PollClaim): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(syncCursors)
      .where(and(eq(syncCursors.workspaceId, claim.workspaceId), eq(syncCursors.accountId, claim.accountId), eq(syncCursors.cursorType, ORDERS_CURSOR_TYPE))).for('update')
    if (!row) return
    const stored = parseCursorState(row.cursorValue)
    if (stored.claim?.token !== claim.token) return
    await tx.update(syncCursors).set({ cursorValue: serializeCursorState({ ...stored, claim: null }), version: sql`${syncCursors.version} + 1` }).where(eq(syncCursors.id, row.id))
  })
}
