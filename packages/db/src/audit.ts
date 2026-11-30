import { and, count, desc, eq, sql } from 'drizzle-orm'
import type { DbOrTx } from './client.ts'
import { auditLogs, user } from './schema/index.ts'

// Audit events (table audit_logs, append-only: triggers refuse UPDATE and DELETE for the app role). Every write function of the
// product data layer records ONE event on the SAME transaction as the change, so a rollback leaves neither. Changes are redacted
// before they are stored: a key that looks like a credential is replaced, so a future caller cannot leak a secret by accident.

// Anchored on whole words so usage counters and attribute names are NOT masked (`tokensUsed`, `inputTokens`, a product attribute named
// "Token" or "Passenger count"). Matched on the key split into words (camelCase, snake_case, kebab-case, spaces): masked when a word
// is password/passwd/secret/credential(s)/authorization/cookie, or the words form apiKey/privateKey/accessToken/refreshToken/
// idToken/bearerToken/authToken/sessionToken, or the key is exactly `token`-with-a-secret-prefix. A bare `token` or `tokens` is NOT masked.
const SECRET_WORD = new Set(['password', 'passwd', 'secret', 'secrets', 'credential', 'credentials', 'authorization', 'cookie', 'cookies'])
const SECRET_PREFIX = new Set(['access', 'refresh', 'id', 'bearer', 'auth', 'session', 'api', 'private', 'client'])
const wordsOf = (key: string): string[] => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
export function isSecretKey(key: string): boolean {
  const w = wordsOf(key)
  if (w.some((x) => SECRET_WORD.has(x))) return true
  // Stryker disable next-line EqualityOperator,ArithmeticOperator: one step further only compares the last word with `undefined`, which matches nothing
  for (let i = 0; i < w.length - 1; i++) {
    if (w[i] === 'api' && w[i + 1] === 'key') return true
    if (w[i] === 'private' && w[i + 1] === 'key') return true
    if (SECRET_PREFIX.has(w[i]!) && (w[i + 1] === 'token' || w[i + 1] === 'secret')) return true
  }
  return false
}
export const REDACTED = '[redacted]'
const MAX_DEPTH = 8

/** JSON-safe, redacted copy: bigint becomes a decimal string, Date an ISO string, undefined is dropped, secret-looking keys are masked. */
export function redactChange(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (depth >= MAX_DEPTH) return '[truncated]'
  if (Array.isArray(value)) return value.map((item) => redactChange(item, depth + 1))
  // Stryker disable next-line ConditionalExpression: typeof undefined is not 'object', so the second test never decides anything
  if (typeof value === 'object' && value !== undefined) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      out[key] = isSecretKey(key) ? REDACTED : redactChange(item, depth + 1)
    }
    return out
  }
  return null
}

/** Who did it: the signed-in user (`context.user.id` on the server, never an id from the client), the system, or the worker. */
export type AuditActor = { type: 'user'; userId: string } | { type: 'system' } | { type: 'worker' }
/** Where the action came from (stored in the change envelope as `source`). */
export type AuditSource = 'ui' | 'telegram' | 'ai' | 'worker'

export type AuditInput = {
  workspaceId: string
  actor: AuditActor
  /** Optional origin of the action, stored in the change envelope (docs/data-model.md, Audit envelope). */
  source?: AuditSource
  action: string
  targetType: string
  targetId: string
  change: unknown
  correlationId?: string | null
}

/** Records one event for a user action. Pass the caller's transaction so the event commits or rolls back with the change. */
export async function recordAudit(tx: DbOrTx, input: AuditInput): Promise<void> {
  await tx.insert(auditLogs).values({
    workspaceId: input.workspaceId,
    actorType: input.actor.type,
    // Stryker disable next-line ConditionalExpression: for the other actors `userId` is undefined, which the insert stores as null as well
    actorUserId: input.actor.type === 'user' ? input.actor.userId : null,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    // Envelope: the caller's change object, plus `source` when given (a reserved top-level key).
    change: redactChange(input.source ? { ...(input.change as object | null ?? {}), source: input.source } : input.change),
    correlationId: input.correlationId ?? null,
    // clock_timestamp(), not the transaction's now(): events of one composed transaction keep their real order in the history.
    occurredAt: sql`clock_timestamp()`,
  })
}

export type AuditEntry = {
  id: string
  occurredAt: Date
  actorType: string
  actorUserId: string | null
  actorName: string | null
  action: string
  change: unknown
  correlationId: string | null
}

export const AUDIT_MAX_PAGE_SIZE = 100

/** Newest first, stable (occurred_at, id), offset pagination with a total. Always scoped by workspace AND target. */
export async function listAudit(
  db: DbOrTx,
  input: { workspaceId: string; targetType: string; targetId: string; page: number; pageSize: number },
): Promise<{ items: AuditEntry[]; total: number }> {
  const pageSize = Math.min(Math.max(1, Math.floor(input.pageSize)), AUDIT_MAX_PAGE_SIZE)
  const page = Math.max(1, Math.floor(input.page))
  const where = and(eq(auditLogs.workspaceId, input.workspaceId), eq(auditLogs.targetType, input.targetType), eq(auditLogs.targetId, input.targetId))
  const [totalRow] = await db.select({ n: count() }).from(auditLogs).where(where)
  const rows = await db
    .select({
      id: auditLogs.id, occurredAt: auditLogs.occurredAt, actorType: auditLogs.actorType, actorUserId: auditLogs.actorUserId,
      actorName: user.name, action: auditLogs.action, change: auditLogs.change, correlationId: auditLogs.correlationId,
    })
    .from(auditLogs)
    .leftJoin(user, eq(user.id, auditLogs.actorUserId))
    .where(where)
    .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize)
  // Defence in depth: whatever an older writer stored is masked again on the way out.
  // Stryker disable next-line OptionalChaining: a count query always returns one row
  return { items: rows.map((row) => ({ ...row, change: redactChange(row.change) })), total: totalRow?.n ?? 0 }
}
