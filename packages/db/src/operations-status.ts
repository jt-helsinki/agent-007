// Operations status (task OPS02): READ-mostly facts for the Settings screen and the app-wide attention banner, plus the one safe write
// (the Telegram notification settings). Everything here is cheap (a handful of indexed or aggregate queries over small tables); no
// filesystem walk, no provider call. Personal data: the notification chat id is read for the caller to mask and is NEVER put in an audit
// change, a log line or a status object.
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Db, DbOrTx } from './client.ts'
import { recordAudit } from './audit.ts'
import { AI_ENABLED_KEY } from './ai-suggestions.ts'
import { NOTIFICATION_SETTINGS_KEY } from './notifications.ts'
import { RECOVERY_MODE_KEY, parseRecoveryMode } from './recovery.ts'
import { settings } from './schema/index.ts'
import { TELEGRAM_STATUS_KEY } from './telegram-offset.ts'
import { WORKER_HEARTBEAT_KEY } from './jobs/heartbeat.ts'

/** Written by `scripts/backup.sh` (owner psql, best effort) after every run: a small status record, no secret, no path. See docs/backup.md. */
export const BACKUP_STATUS_KEY = 'backup.status'
// Recovery mode (task H03): the key and the fail-safe parser live in recovery.ts, so the banner and the worker's write hold read the setting the same way.
export { RECOVERY_MODE_KEY }

export const backupStatusSchema = z.object({
  runId: z.string().max(64),
  status: z.enum(['ok', 'failed']),
  finishedAt: z.iso.datetime(),
  stage: z.string().max(32),
  check: z.enum(['structure', 'deep']).optional(),
  quiesced: z.boolean().optional(),
})
export type BackupStatusRecord = z.infer<typeof backupStatusSchema>

export type OperationsSettingRow = { value: unknown; ageMs: number }

export type OperationsSnapshot = {
  /** The database clock at read time (every age below is measured against it). */
  now: Date
  heartbeat: { at: string | null; version: string | null; ageMs: number } | null
  /** Last finished job and counts from the job ledger. */
  jobs: { lastFinishedAt: Date | null; queued: number; failed: number }
  telegramStatus: OperationsSettingRow | null
  backup: { record: BackupStatusRecord | null; malformed: boolean } | null
  recovery: { active: boolean; since: string | null }
  aiEnabledValue: unknown
  notificationValue: unknown
  ai: { generations: number; succeeded: number; failed: number; byCurrency: { currency: string; costMicros: string }[] }
  storage: { images: number; videos: number; originalsBytes: number; derivativesBytes: number }
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

async function readSettingRows(db: DbOrTx, workspaceId: string) {
  const { rows } = await db.execute<{ key: string; value: unknown; age_ms: number; now: Date | string }>(sql`
    select key, value, (extract(epoch from (clock_timestamp() - updated_at)) * 1000)::float8 as age_ms, clock_timestamp() as now
    from settings
    where workspace_id = ${workspaceId} and key in (${WORKER_HEARTBEAT_KEY}, ${TELEGRAM_STATUS_KEY}, ${BACKUP_STATUS_KEY}, ${RECOVERY_MODE_KEY}, ${AI_ENABLED_KEY}, ${NOTIFICATION_SETTINGS_KEY})`)
  return rows
}

/** The health-relevant part only (heartbeat, jobs, Telegram, backup, recovery). Used by the banner, polled every minute. */
export async function readHealthSnapshot(db: DbOrTx, workspaceId: string): Promise<Pick<OperationsSnapshot, 'now' | 'heartbeat' | 'telegramStatus' | 'backup' | 'recovery'>> {
  const { rows: clock } = await db.execute<{ now: Date | string }>(sql`select clock_timestamp() as now`)
  const now = new Date(clock[0]!.now)
  const byKey = new Map((await readSettingRows(db, workspaceId)).map((r) => [r.key, r]))
  const hb = byKey.get(WORKER_HEARTBEAT_KEY)
  const hbValue = hb ? asObject(hb.value) : null
  const backupRow = byKey.get(BACKUP_STATUS_KEY)
  const backupParsed = backupRow ? backupStatusSchema.safeParse(backupRow.value) : null
  const telegram = byKey.get(TELEGRAM_STATUS_KEY)
  const rec = parseRecoveryMode(byKey.get(RECOVERY_MODE_KEY)?.value)
  return {
    now,
    heartbeat: hb ? { at: typeof hbValue!.at === 'string' ? hbValue!.at : null, version: typeof hbValue!.version === 'string' ? hbValue!.version : null, ageMs: Number(hb.age_ms) } : null,
    telegramStatus: telegram ? { value: telegram.value, ageMs: Number(telegram.age_ms) } : null,
    backup: backupRow ? { record: backupParsed?.success ? backupParsed.data : null, malformed: !backupParsed?.success } : null,
    recovery: { active: rec.active, since: rec.since },
  }
}

/** Everything the Settings screen shows. */
export async function readOperationsSnapshot(db: DbOrTx, workspaceId: string): Promise<OperationsSnapshot> {
  const health = await readHealthSnapshot(db, workspaceId)
  const byKey = new Map((await readSettingRows(db, workspaceId)).map((r) => [r.key, r]))

  const { rows: jobRows } = await db.execute<{ last_finished: Date | string | null; queued: number; failed: number }>(sql`
    select max(finished_at) filter (where status = 'succeeded') as last_finished,
           count(*) filter (where status = 'queued')::int as queued,
           count(*) filter (where status = 'failed')::int as failed
    from job_records where workspace_id = ${workspaceId}`)
  const jr = jobRows[0]!

  const { rows: aiRows } = await db.execute<{ generations: number; succeeded: number; failed: number }>(sql`
    select count(*)::int as generations, count(*) filter (where status = 'succeeded')::int as succeeded, count(*) filter (where status = 'failed')::int as failed
    from ai_generations where workspace_id = ${workspaceId}`)
  const { rows: costRows } = await db.execute<{ currency: string; micros: string }>(sql`
    select cost_currency as currency, sum(cost_micros)::text as micros from ai_generations
    where workspace_id = ${workspaceId} and cost_micros is not null group by cost_currency order by cost_currency`)

  // Derivative bytes come from the `variants` jsonb of the rows (sizes written at derivation time), not from a filesystem walk.
  const { rows: storageRows } = await db.execute<{ images: number; videos: number; originals: string; derivatives: string }>(sql`
    select count(*) filter (where media_kind = 'image')::int as images,
           count(*) filter (where media_kind = 'video')::int as videos,
           coalesce(sum(bytes), 0)::text as originals,
           coalesce(sum((select coalesce(sum((v->>'bytes')::bigint), 0) from jsonb_array_elements(variants) v)), 0)::text as derivatives
    from product_images where workspace_id = ${workspaceId}`)
  const sr = storageRows[0]!

  return {
    ...health,
    jobs: { lastFinishedAt: jr.last_finished ? new Date(jr.last_finished) : null, queued: jr.queued, failed: jr.failed },
    aiEnabledValue: byKey.get(AI_ENABLED_KEY)?.value,
    notificationValue: byKey.get(NOTIFICATION_SETTINGS_KEY)?.value,
    ai: { generations: aiRows[0]!.generations, succeeded: aiRows[0]!.succeeded, failed: aiRows[0]!.failed, byCurrency: costRows.map((r) => ({ currency: r.currency, costMicros: r.micros })) },
    storage: { images: sr.images, videos: sr.videos, originalsBytes: Number(sr.originals), derivativesBytes: Number(sr.derivatives) },
  }
}

export const CHAT_ID_PATTERN = /^-?\d{1,20}$/

export type SaveNotificationSettingsInput = {
  workspaceId: string
  actorUserId: string
  enabled: boolean
  /** Absent = keep the stored id. */
  chatId?: string | undefined
  correlationId: string
}
export type SaveNotificationSettingsResult = { ok: true; enabled: boolean; chatId: string | null } | { ok: false; code: 'chat_id_required' | 'chat_id_invalid' }

/**
 * Upserts `notifications.telegram` = `{ enabled, chatId }` and records ONE audit event in the same transaction. The audit change holds
 * `enabled` and whether the id changed, never the id. Enabling needs a chat id (new or stored).
 */
export async function saveNotificationSettings(db: Db, input: SaveNotificationSettingsInput): Promise<SaveNotificationSettingsResult> {
  if (input.chatId !== undefined && !CHAT_ID_PATTERN.test(input.chatId)) return { ok: false, code: 'chat_id_invalid' }
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ id: settings.id, value: settings.value }).from(settings)
      .where(and(eq(settings.workspaceId, input.workspaceId), eq(settings.key, NOTIFICATION_SETTINGS_KEY))).for('update')
    const stored = asObject(row?.value)
    const storedChat = typeof stored.chatId === 'string' && CHAT_ID_PATTERN.test(stored.chatId) ? stored.chatId : null
    const chatId = input.chatId ?? storedChat
    if (input.enabled && chatId === null) return { ok: false as const, code: 'chat_id_required' as const }
    const value = { enabled: input.enabled, chatId }
    const [saved] = await tx.insert(settings).values({ workspaceId: input.workspaceId, key: NOTIFICATION_SETTINGS_KEY, value })
      .onConflictDoUpdate({ target: [settings.workspaceId, settings.key], set: { value, version: sql`${settings.version} + 1` } })
      .returning({ id: settings.id })
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: 'ui', action: 'settings.notifications.update',
      targetType: 'settings', targetId: saved!.id, change: { enabled: input.enabled, chatIdChanged: chatId !== storedChat, chatIdSet: chatId !== null }, correlationId: input.correlationId,
    })
    return { ok: true as const, enabled: input.enabled, chatId }
  })
}
