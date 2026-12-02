// Settings and operations functions without TanStack Start, so Vitest runs them against real PostgreSQL (same layering as products.core.ts).
// `ctx` always comes from the middleware. Nothing here calls Telegram, an AI provider or the filesystem.
import { readHealthSnapshot, readOperationsSnapshot, readSyncHealth, saveNotificationSettings, CHAT_ID_PATTERN, type Db, type OperationsSnapshot } from '@marketplace/db'
import { randomUUID } from 'node:crypto'
import type { Ctx } from './ctx'
import type {
  AttentionReasonDto, BackupHealthDto, HealthDto, OperationsStatusDto, SaveNotificationsResultDto, SyncHealthDto, TelegramHealthDto, TelegramStateDto, WorkerHealthDto,
} from './operations-dto'
import { staleSyncSentence } from '@marketplace/domain'
import { PublicError } from './public-errors'

/** The worker refreshes its heartbeat every 30 s: three missed beats and a margin means it is not running. */
export const WORKER_STALE_MS = 3 * 60_000
/** The poller publishes on every state change and at least once a minute while it works; ten minutes of silence means it is not running. */
export const TELEGRAM_STALE_MS = 10 * 60_000
/** A backup older than this is reported (the plan runs them hourly or nightly; 48 h is two missed nights). */
export const BACKUP_OLD_MS = 48 * 3_600_000

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown, max = 64): string | null => (typeof v === 'string' && v.length <= max ? v : null)
const iso = (v: unknown): string | null => {
  const s = str(v, 40)
  return s !== null && !Number.isNaN(new Date(s).getTime()) ? s : null
}

/** `•••123`: the last three digits only. Short ids are fully hidden. */
export function maskChatId(chatId: string | null): string | null {
  if (chatId === null || !CHAT_ID_PATTERN.test(chatId)) return null
  const digits = chatId.replace('-', '')
  return digits.length > 3 ? `•••${digits.slice(-3)}` : '•••'
}

export function workerHealth(heartbeat: OperationsSnapshot['heartbeat']): WorkerHealthDto {
  if (!heartbeat) return { state: 'none', lastBeatAt: null, ageSeconds: null, version: null }
  return { state: heartbeat.ageMs > WORKER_STALE_MS ? 'stale' : 'ok', lastBeatAt: heartbeat.at, ageSeconds: Math.max(0, Math.round(heartbeat.ageMs / 1000)), version: heartbeat.version }
}

export function telegramHealth(row: OperationsSnapshot['telegramStatus']): TelegramHealthDto {
  if (!row) return { state: 'not_configured', lastPollAt: null, lastErrorCode: null, updatedAt: null, accepted: null, dropped: null, skipped: null, allowlistCount: null }
  const v = asObject(row.value)
  const code = str(v.lastErrorCode, 40)
  let state: TelegramStateDto
  if (row.ageMs > TELEGRAM_STALE_MS) state = 'stale'
  else if (v.state === 'unauthorized') state = 'unauthorized'
  else if (v.state === 'backoff') state = code === 'telegram_conflict' ? 'conflict' : 'backoff'
  else if (v.state === 'running') state = 'running'
  else state = 'stopped'
  return {
    state, lastPollAt: iso(v.lastPollAt), lastErrorCode: code, updatedAt: iso(v.updatedAt), accepted: num(v.accepted), dropped: num(v.dropped), skipped: num(v.skipped), allowlistCount: num(v.allowlist),
  }
}

export function backupHealth(backup: OperationsSnapshot['backup'], now: Date): BackupHealthDto {
  const none: BackupHealthDto = { state: 'not_reported', finishedAt: null, ageHours: null, stage: null, check: null }
  if (!backup?.record) return none
  const r = backup.record
  const ageMs = now.getTime() - new Date(r.finishedAt).getTime()
  const state = r.status === 'failed' ? 'failed' : ageMs > BACKUP_OLD_MS ? 'old' : 'ok'
  return { state, finishedAt: r.finishedAt, ageHours: Math.max(0, Math.floor(ageMs / 3_600_000)), stage: r.stage, check: r.check ?? null }
}

export function attentionReasons(h: Pick<HealthDto, 'worker' | 'telegram' | 'backup' | 'recovery'> & { sync?: SyncHealthDto }): AttentionReasonDto[] {
  const out: AttentionReasonDto[] = []
  if (h.recovery.active) out.push({ code: 'recovery_mode', title: 'Recovery mode is on', detail: 'The data was restored from a backup. Check the details against the marketplaces before you resume.' })
  if (h.worker.state === 'stale') out.push({ code: 'worker_stale', title: 'The background worker is not responding', detail: 'Photos from Telegram and notifications wait until it runs again.' })
  if (h.telegram.state === 'unauthorized') out.push({ code: 'telegram_unauthorized', title: 'Telegram rejected the bot token', detail: 'Photos sent to the bot are not received until the token is fixed.' })
  if (h.telegram.state === 'conflict') out.push({ code: 'telegram_conflict', title: 'Another program is reading the Telegram bot', detail: 'A second instance or a webhook is using the same bot, so photos may not arrive.' })
  const stale = h.sync?.accounts.filter((a) => a.state === 'stale').length ?? 0
  if (stale > 0) out.push({ code: 'sync_stale', title: 'Sales monitoring is behind', detail: `${staleSyncSentence(stale)} New orders may not be seen, so stock could be out of date. Check the connection on the Accounts screen.` })
  // The provider's own delay (a rate limit or an outage it reported) is shown as such: nothing to fix on our side, and no alert is sent for it.
  const delayed = h.sync?.accounts.filter((a) => a.state === 'provider_delay').length ?? 0
  if (delayed > 0) out.push({ code: 'sync_provider_delay', title: 'A marketplace is slowing down sync', detail: `${delayed === 1 ? '1 account is' : `${delayed} accounts are`} waiting on the marketplace (rate limit or outage). Sync resumes by itself.` })
  if (h.backup.state === 'failed') out.push({ code: 'backup_failed', title: 'The last backup failed', detail: 'Run the backup again and check its output.' })
  if (h.backup.state === 'old') out.push({ code: 'backup_old', title: 'The last backup is more than 48 hours old', detail: 'Run a backup soon.' })
  return out
}

function healthOf(s: Pick<OperationsSnapshot, 'now' | 'heartbeat' | 'telegramStatus' | 'backup' | 'recovery'>, sync: SyncHealthDto): HealthDto {
  const base = { worker: workerHealth(s.heartbeat), telegram: telegramHealth(s.telegramStatus), backup: backupHealth(s.backup, s.now), recovery: s.recovery, sync }
  return { checkedAt: s.now.toISOString(), ...base, reasons: attentionReasons(base) }
}

/** Light read for the app-wide banner (worker, Telegram, backup, recovery only). */
export async function getHealthCore(db: Db, ctx: Ctx): Promise<HealthDto> {
  const snapshot = await readHealthSnapshot(db, ctx.workspace.id)
  return healthOf(snapshot, await syncHealthOf(db, ctx.workspace.id, snapshot.now))
}

/** Sync health (task S06, N12) as the wire type: ids, names, ages and fixed codes only. */
async function syncHealthOf(db: Db, workspaceId: string, now: Date): Promise<SyncHealthDto> {
  const rows = await readSyncHealth(db, workspaceId, now)
  return {
    accounts: rows.map((r) => ({
      accountId: r.accountId, accountName: r.accountName, scope: r.scope, state: r.state, ageSeconds: r.ageSeconds, thresholdSeconds: r.thresholdSeconds, cause: r.cause,
      needsReconnect: r.needsReconnect, lastSuccessAt: r.lastSuccessAt?.toISOString() ?? null,
    })),
  }
}

/** Decimal text of a cost in millionths, at least 2 and at most 6 decimals ("0.0123", "12.30"). */
export function formatMicros(micros: string): string {
  const n = BigInt(micros)
  const whole = n / 1_000_000n
  const frac = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0')
  return `${whole}.${frac}`
}

export async function getOperationsStatusCore(db: Db, ctx: Ctx): Promise<OperationsStatusDto> {
  const s = await readOperationsSnapshot(db, ctx.workspace.id)
  const sync = await syncHealthOf(db, ctx.workspace.id, s.now)
  const notif = asObject(s.notificationValue)
  const chatId = typeof notif.chatId === 'string' ? notif.chatId : null
  const ai = asObject(s.aiEnabledValue)
  const aiState = typeof ai.enabled === 'boolean' ? (ai.enabled ? 'enabled' : 'disabled') : 'not_configured'
  return {
    ...healthOf(s, sync),
    notifications: { enabled: notif.enabled === true && maskChatId(chatId) !== null, chatIdMasked: maskChatId(chatId) },
    ai: {
      enabled: aiState === 'enabled', state: aiState, providerConfigured: false, generations: s.ai.generations, succeeded: s.ai.succeeded, failed: s.ai.failed,
      costs: s.ai.byCurrency.map((c) => ({ currency: c.currency, amount: formatMicros(c.costMicros) })),
    },
    storage: s.storage,
    jobs: { lastFinishedAt: s.jobs.lastFinishedAt?.toISOString() ?? null, queued: s.jobs.queued, failed: s.jobs.failed },
  }
}

export async function saveNotificationSettingsCore(db: Db, ctx: Ctx, input: { enabled: boolean; chatId?: string | undefined }, correlationId: string = randomUUID()): Promise<SaveNotificationsResultDto> {
  const result = await saveNotificationSettings(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, enabled: input.enabled, chatId: input.chatId, correlationId })
  if (!result.ok) throw new PublicError(result.code, 422)
  return { ok: true, enabled: result.enabled, chatIdMasked: maskChatId(result.chatId) }
}
