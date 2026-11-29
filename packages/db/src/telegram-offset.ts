// Telegram ingress persistence (task C01). The long-poll offset is a `settings` row (key `telegram.offset`, value `{ next, botId,
// lastAcceptedAt }`), because `sync_cursors.account_id` is NOT NULL and references marketplace_accounts. The offset is written in the SAME
// transaction as the update it acknowledges (`persistTelegramUpdate`), so a crash can only replay an update (idempotent intake), never lose one.
// Keys `telegram.offset`, `telegram.skipped` and `telegram.status` are INTERNAL: generic settings listings (OPS01/OPS02) must hide `telegram.*`.
// Personal data: nothing here logs or stores an update body; the rows hold integers, fixed codes and timestamps only.
import { and, eq, sql } from 'drizzle-orm'
import type { Db, DbOrTx } from './client.ts'
import { ADVISORY_LOCKS } from './locks.ts'
import { NOTIFICATION_SETTINGS_KEY } from './notifications.ts'
import { settings } from './schema/index.ts'

export const TELEGRAM_OFFSET_KEY = 'telegram.offset'
export const TELEGRAM_SKIPPED_KEY = 'telegram.skipped'
export const TELEGRAM_STATUS_KEY = 'telegram.status'
export const TELEGRAM_SKIPPED_MAX = 20

export type TelegramOffsetState = { next: number; lastAcceptedAt: Date | null }
export type SkippedEntry = { updateId: number; code: string; at: string }

async function readRow(db: DbOrTx, workspaceId: string, key: string): Promise<unknown> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, key)))
  return row?.value
}

async function upsert(tx: DbOrTx, workspaceId: string, key: string, value: unknown): Promise<void> {
  await tx
    .insert(settings)
    .values({ workspaceId, key, value })
    .onConflictDoUpdate({ target: [settings.workspaceId, settings.key], set: { value, version: sql`${settings.version} + 1` } })
}

/** The stored offset state for this bot, or `{ next: 0, lastAcceptedAt: null }`. A row written for ANOTHER bot id (the token was replaced) is ignored: update ids of a different bot are unrelated. */
export async function readTelegramOffsetState(db: DbOrTx, workspaceId: string, botId: string): Promise<TelegramOffsetState> {
  const value = (await readRow(db, workspaceId, TELEGRAM_OFFSET_KEY)) as { next?: unknown; botId?: unknown; lastAcceptedAt?: unknown } | undefined
  if (!value || typeof value !== 'object' || value.botId !== botId) return { next: 0, lastAcceptedAt: null }
  const next = typeof value.next === 'number' && Number.isSafeInteger(value.next) && value.next >= 0 ? value.next : 0
  const at = typeof value.lastAcceptedAt === 'string' ? new Date(value.lastAcceptedAt) : null
  return { next, lastAcceptedAt: at && !Number.isNaN(at.getTime()) ? at : null }
}

export async function readTelegramOffset(db: DbOrTx, workspaceId: string, botId: string): Promise<number> {
  return (await readTelegramOffsetState(db, workspaceId, botId)).next
}

async function writeTelegramOffset(tx: DbOrTx, workspaceId: string, botId: string, next: number, now: Date): Promise<void> {
  await upsert(tx, workspaceId, TELEGRAM_OFFSET_KEY, { next, botId, lastAcceptedAt: now.toISOString() })
}

/** Update ids restarted below the stored offset after a long idle period: continue from `next` (the first id the bot now delivers). */
export async function resetTelegramOffset(db: Db, workspaceId: string, botId: string, next: number, now: Date = new Date()): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${ADVISORY_LOCKS.telegramPoller}::bigint)`)
    await writeTelegramOffset(tx, workspaceId, botId, next, now)
  })
}

export async function readTelegramSkipped(db: DbOrTx, workspaceId: string): Promise<SkippedEntry[]> {
  const value = (await readRow(db, workspaceId, TELEGRAM_SKIPPED_KEY)) as { items?: unknown } | undefined
  return Array.isArray(value?.items) ? (value!.items as SkippedEntry[]) : []
}

/** Appends to the ring of the last 20 skipped updates (`{ updateId, code, at }`: no personal data). Same transaction as the offset. */
async function appendSkipped(tx: DbOrTx, workspaceId: string, entry: SkippedEntry): Promise<void> {
  const items = [...(await readTelegramSkipped(tx, workspaceId)), entry].slice(-TELEGRAM_SKIPPED_MAX)
  await upsert(tx, workspaceId, TELEGRAM_SKIPPED_KEY, { items })
}

export type PersistedUpdate<T> = { applied: true; result: T } | { applied: false }

/**
 * Applies ONE update and advances the stored offset to `updateId + 1` in ONE transaction: `apply` (the intake, or nothing for a message
 * the policy ignores) runs first, the offset write last, so the offset never moves past an update that was not persisted and an exception
 * anywhere rolls everything back. `options.ring` (evaluated after `apply`) returns a fixed code when the update must leave a durable record
 * in the `telegram.skipped` ring (written in the same transaction). An advisory lock serialises concurrent pollers; an update below the
 * stored offset is skipped without calling `apply` (`applied: false`).
 */
export async function persistTelegramUpdate<T>(
  db: Db,
  input: { workspaceId: string; botId: string; updateId: number; now?: Date },
  apply: (tx: DbOrTx) => Promise<T>,
  options: { ring?: (result: T) => string | null } = {},
): Promise<PersistedUpdate<T>> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${ADVISORY_LOCKS.telegramPoller}::bigint)`)
    const { next } = await readTelegramOffsetState(tx, input.workspaceId, input.botId)
    if (input.updateId < next) return { applied: false } as const
    const result = await apply(tx)
    const now = input.now ?? new Date()
    const code = options.ring?.(result)
    if (code) await appendSkipped(tx, input.workspaceId, { updateId: input.updateId, code, at: now.toISOString() })
    await writeTelegramOffset(tx, input.workspaceId, input.botId, input.updateId + 1, now)
    return { applied: true, result } as const
  })
}

/** Publishes the worker's own status row (`telegram.status`). The caller passes a whitelisted object (states, codes, counters, timestamps). */
export async function writeTelegramStatus(db: DbOrTx, workspaceId: string, value: Record<string, string | number | null>): Promise<void> {
  await upsert(db, workspaceId, TELEGRAM_STATUS_KEY, value)
}

/**
 * Creates `notifications.telegram` = `{ "enabled": true, "chatId": "<id>" }` only if the key does not exist (idempotent, never overwrites
 * an owner's choice, including a disabled one). Returns whether it was created. A private chat id equals the user id.
 */
export async function seedTelegramNotificationSettings(db: DbOrTx, workspaceId: string, chatId: string): Promise<boolean> {
  const rows = await db
    .insert(settings)
    .values({ workspaceId, key: NOTIFICATION_SETTINGS_KEY, value: { enabled: true, chatId } })
    .onConflictDoNothing({ target: [settings.workspaceId, settings.key] })
    .returning({ id: settings.id })
  return rows.length > 0
}
