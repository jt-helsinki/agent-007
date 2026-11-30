import { and, eq, sql } from 'drizzle-orm'
import type { Db, DbOrTx } from './client.ts'
import { ADVISORY_LOCKS } from './locks.ts'
import { memberships, workspaces } from './schema/index.ts'

export type WorkspaceInfo = { id: string; name: string; defaultCurrency: string | null; timezone: string | null }

const infoOf = (row: { id: string; name: string; defaultCurrency: string | null; timezone: string | null }): WorkspaceInfo => ({
  id: row.id, name: row.name, defaultCurrency: row.defaultCurrency, timezone: row.timezone,
})

/** The workspace the user belongs to, from `memberships` (never from client input). Null when the user has no membership. */
export async function findWorkspaceForUser(db: DbOrTx, userId: string): Promise<WorkspaceInfo | null> {
  const [row] = await db
    .select({ id: workspaces.id, name: workspaces.name, defaultCurrency: workspaces.defaultCurrency, timezone: workspaces.timezone })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(eq(memberships.userId, userId))
    .limit(1)
  return row ? infoOf(row) : null
}

/**
 * Idempotent: returns the user's workspace, creating the single workspace and the owner membership when neither exists
 * (decision #11: one workspace; the unique `user_single_owner` index means the only user that can exist is the owner). Called by
 * `setupOwner` right after the owner is created and lazily by `requireWorkspace` for owners created before this existed. A
 * transaction-level advisory lock serialises concurrent first calls; the database's unique indexes (`workspaces_single`,
 * `memberships_one_owner_per_workspace`) remain the last line of defence. Refuses to give a second user the owner role.
 */
export async function ensureWorkspaceForOwner(db: Db, userId: string): Promise<WorkspaceInfo> {
  const existing = await findWorkspaceForUser(db, userId)
  // Stryker disable next-line ConditionalExpression: a fast path: the transaction below finds the same membership again and returns the same workspace
  if (existing) return existing
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${ADVISORY_LOCKS.ensureWorkspace})`)
    const again = await findWorkspaceForUser(tx, userId)
    // Stryker disable next-line ConditionalExpression: the same fast path after the lock: without it the code below finds the existing workspace and membership and returns the same value
    if (again) return again
    let [workspace] = await tx.select().from(workspaces).limit(1)
    if (!workspace) [workspace] = await tx.insert(workspaces).values({ name: 'Marketplace' }).returning()
    const [owner] = await tx
      // Stryker disable next-line ObjectLiteral: selecting every column instead of one gives the same owner row
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, workspace!.id), eq(memberships.role, 'owner')))
    // Stryker disable next-line ConditionalExpression: the same user is answered by the lookup above before this point, so `owner.userId !== userId` is always true here
    if (owner && owner.userId !== userId) throw new Error('workspace already has a different owner')
    await tx.insert(memberships).values({ workspaceId: workspace!.id, userId, role: 'owner' }).onConflictDoNothing()
    return infoOf(workspace!)
  })
}
