// Recovery mode (task H03, requirements R30/N06/N08/N16, journey J6): after a restore the app must not touch a marketplace until the owner has seen what
// happened while the data was gone. The setting `recovery.mode` (`{ active, since }`, one per workspace) is READ by the worker before every external
// write (`apps/worker/src/recovery/hold.ts`) and shown by the app-wide banner (OPS02). This file is the storage and the rules; no provider is called here.
//
// FAIL SAFE: an absent row is "off"; a row that is not exactly `{ active: false, ... }` is "on" (a damaged value must never switch writes back on).
// RESUME is refused until, for every connected account, (1) an order scan finished AFTER recovery began (the poller starts from the stored watermark
// minus its overlap, so a scan after a restore also reads everything that happened since the backup), (2) a reconciliation finished after recovery
// began and ended `ok`, and (3) no reconciliation difference is open. The owner's confirmation is a required input, never implied.
// Audit and logs carry counts and fixed codes only.
import { and, count, eq, sql } from 'drizzle-orm'
import { ORDERS_CURSOR_TYPE, parseCursorState } from '@marketplace/domain'
import { recordAudit, type AuditActor } from './audit.ts'
import type { Db, DbOrTx } from './client.ts'
import { listReconcilableAccounts } from './reconciliation.ts'
import { reconciliationDifferences, reconciliationRuns, settings, syncCursors, marketplaceAccounts } from './schema/index.ts'

/** The setting that holds the recovery state (one row per workspace). Written by `scripts/recovery.sh`, `restore.sh` and the resume; read by the worker and the banner. */
export const RECOVERY_MODE_KEY = 'recovery.mode'

export type RecoveryMode = { readonly active: boolean; readonly since: string | null }

const isoOf = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null)

/** Absent: off. `{ active: false }`: off. Anything else (true, damaged, not an object): on, so a bad value never re-enables writes. */
export function parseRecoveryMode(value: unknown | undefined): RecoveryMode {
  if (value === undefined) return { active: false, since: null }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const o = value as Record<string, unknown>
    if (o.active === false) return { active: false, since: isoOf(o.since) }
    return { active: true, since: isoOf(o.since) }
  }
  return { active: true, since: null }
}

export async function readRecoveryMode(db: DbOrTx, workspaceId: string): Promise<RecoveryMode> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, RECOVERY_MODE_KEY)))
  return parseRecoveryMode(row?.value)
}

export type StartRecoveryInput = { workspaceId: string; actor: AuditActor; now?: Date; correlationId?: string | null
  /** Always rewrite the start time (right after a restore: a backup taken while recovery was on carries the OLD start time, and every scan after it would count as done). */
  restart?: boolean }

/** Switches recovery mode on. Already on with a valid start time: nothing changes (the first start time is what the resume checks measure against), unless `restart` is set. */
export async function startRecoveryMode(db: Db, input: StartRecoveryInput): Promise<{ since: string; alreadyActive: boolean }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'recovery:' + input.workspaceId}))`)
    // The database clock (the reconciliation times come from it too); a test may pin it.
    const since = (input.now ?? new Date((await tx.execute<{ t: Date | string }>(sql`select clock_timestamp() as t`)).rows[0]!.t)).toISOString()
    const current = await readRecoveryMode(tx, input.workspaceId)
    if (current.active && current.since !== null && input.restart !== true) return { since: current.since, alreadyActive: true }
    const [saved] = await tx.insert(settings).values({ workspaceId: input.workspaceId, key: RECOVERY_MODE_KEY, value: { active: true, since } })
      .onConflictDoUpdate({ target: [settings.workspaceId, settings.key], set: { value: { active: true, since }, version: sql`${settings.version} + 1`, updatedAt: sql`now()` } })
      .returning({ id: settings.id })
    await recordAudit(tx, { workspaceId: input.workspaceId, actor: input.actor, action: input.restart === true ? 'recovery.restart' : 'recovery.start', targetType: 'settings', targetId: saved!.id, change: { since, restart: input.restart === true }, correlationId: input.correlationId ?? null })
    return { since, alreadyActive: false }
  })
}

export type AccountRecoveryCheck = {
  readonly accountId: string
  /** `not_applicable`: the provider cannot list orders. */
  readonly orders: 'ok' | 'not_scanned' | 'scan_unfinished' | 'not_applicable'
  readonly reconcile: 'ok' | 'not_run' | 'not_clean'
}
export type RecoveryChecklist = {
  readonly mode: RecoveryMode
  readonly accounts: readonly AccountRecoveryCheck[]
  readonly openDifferences: number
  readonly ready: boolean
  /** Fixed codes: `not_active`, `since_unknown`, `orders_<state>:<n>`, `reconcile_<state>:<n>`, `open_differences:<n>` (counts, never ids). */
  readonly blockers: readonly string[]
}

/** The run codes that count as a finished, trustworthy reconciliation: a full run, or a provider with nothing to list. */
const CLEAN_RUN_CODES: readonly string[] = ['ok', 'list_unsupported']

export async function recoveryChecklist(db: DbOrTx, workspaceId: string): Promise<RecoveryChecklist> {
  const mode = await readRecoveryMode(db, workspaceId)
  const since = mode.since === null ? null : new Date(mode.since)
  const accounts = await listReconcilableAccounts(db, workspaceId)
  // Only an account whose stored capabilities SAY its provider cannot list orders is exempt from the order scan; missing or unknown capabilities need the scan (fail safe).
  const exempt = new Set((await db.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.workspaceId, workspaceId), sql`${marketplaceAccounts.capabilities} -> 'orders' ->> 'polling' = 'false'`))).map((r) => r.id))
  const cursors = new Map((await db.select().from(syncCursors).where(and(eq(syncCursors.workspaceId, workspaceId), eq(syncCursors.cursorType, ORDERS_CURSOR_TYPE)))).map((r) => [r.accountId, r]))
  const runs = new Map((await db.select().from(reconciliationRuns).where(eq(reconciliationRuns.workspaceId, workspaceId))).map((r) => [r.accountId, r]))
  const after = (d: Date | null): boolean => since !== null && d !== null && d.getTime() > since.getTime()

  const checks: AccountRecoveryCheck[] = accounts.map(({ id }) => {
    const cursor = cursors.get(id)
    const orders: AccountRecoveryCheck['orders'] = exempt.has(id) ? 'not_applicable'
      : !cursor || !after(cursor.lastSyncedAt) ? 'not_scanned'
        : parseCursorState(cursor.cursorValue).scan !== null ? 'scan_unfinished' : 'ok'
    const run = runs.get(id)
    const reconcile: AccountRecoveryCheck['reconcile'] = !run || !after(run.lastFinishedAt) ? 'not_run' : run.lastCode !== null && CLEAN_RUN_CODES.includes(run.lastCode) ? 'ok' : 'not_clean'
    return { accountId: id, orders, reconcile }
  })
  const [open] = await db.select({ n: count() }).from(reconciliationDifferences).where(and(eq(reconciliationDifferences.workspaceId, workspaceId), eq(reconciliationDifferences.status, 'open')))
  const openDifferences = Number(open?.n ?? 0)

  const blockers: string[] = []
  if (!mode.active) blockers.push('not_active')
  else if (mode.since === null) blockers.push('since_unknown')
  for (const state of ['not_scanned', 'scan_unfinished'] as const) {
    const n = checks.filter((c) => c.orders === state).length
    if (n > 0) blockers.push(`orders_${state}:${n}`)
  }
  for (const state of ['not_run', 'not_clean'] as const) {
    const n = checks.filter((c) => c.reconcile === state).length
    if (n > 0) blockers.push(`reconcile_${state}:${n}`)
  }
  if (openDifferences > 0) blockers.push(`open_differences:${openDifferences}`)
  return { mode, accounts: checks, openDifferences, ready: blockers.length === 0, blockers }
}

export type ResumeRecoveryInput = { workspaceId: string; actor: AuditActor; /** The owner's explicit confirmation (typed, not defaulted). */ confirmed: boolean; now?: Date; correlationId?: string | null }
export type ResumeRecoveryResult = { readonly ok: true; readonly resumedAt: string } | { readonly ok: false; readonly reason: 'not_confirmed' | 'not_ready'; readonly blockers: readonly string[] }

/** Switches recovery mode off, once the checklist is complete AND the owner confirmed. One audit event (counts only). */
export async function resumeRecovery(db: Db, input: ResumeRecoveryInput): Promise<ResumeRecoveryResult> {
  if (input.confirmed !== true) return { ok: false, reason: 'not_confirmed', blockers: [] }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'recovery:' + input.workspaceId}))`)
    const list = await recoveryChecklist(tx, input.workspaceId)
    if (!list.ready) return { ok: false as const, reason: 'not_ready' as const, blockers: list.blockers }
    const resumedAt = (input.now ?? new Date()).toISOString()
    const value = { active: false, since: list.mode.since, resumedAt }
    const [saved] = await tx.update(settings).set({ value, version: sql`${settings.version} + 1`, updatedAt: sql`now()` })
      .where(and(eq(settings.workspaceId, input.workspaceId), eq(settings.key, RECOVERY_MODE_KEY))).returning({ id: settings.id })
    await recordAudit(tx, { workspaceId: input.workspaceId, actor: input.actor, action: 'recovery.resume', targetType: 'settings', targetId: saved!.id, change: { since: list.mode.since, accounts: list.accounts.length }, correlationId: input.correlationId ?? null })
    return { ok: true as const, resumedAt }
  })
}

/**
 * Puts a claimed operation intent back the way it was before the claim and gives the attempt back (recovery hold: nothing was sent). Conditional on
 * the claim (the fence), so a takeover is not undone. An intent that was `in_progress` before the claim goes back as `uncertain` (a lease that ran out:
 * an earlier attempt may have written), which keeps `writeMayHaveStarted` true and is claimable at once.
 */
export async function releaseIntentClaim(db: Db, intent: { id: string; workspaceId: string; fence: number; priorStatus: 'pending' | 'uncertain' | 'in_progress' }): Promise<boolean> {
  const status = intent.priorStatus === 'in_progress' ? 'uncertain' : intent.priorStatus
  const rows = await db.execute(sql`update operation_intents set status = ${status}, attempts = greatest(attempts - 1, 0), version = version + 1
    where id = ${intent.id} and workspace_id = ${intent.workspaceId} and version = ${intent.fence} and status = 'in_progress' returning id`)
  return rows.rows.length === 1
}
