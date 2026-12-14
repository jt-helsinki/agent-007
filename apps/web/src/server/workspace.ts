import { ensureWorkspaceForOwner, findWorkspaceForUser, type Db, type WorkspaceInfo } from '@marketplace/db'

/**
 * The single workspace of the signed-in user, from `memberships` (never from client input). A user created before workspaces
 * existed has none yet: it is created here, idempotently (`ensureWorkspaceForOwner` refuses a second owner membership). Since Clerk (H12) `mirrorClerkUser`
 * creates the membership at the first sign-in, so this is the repair path. Plain function so tests run it against real PostgreSQL.
 */
export async function resolveWorkspace(db: Db, userId: string): Promise<WorkspaceInfo> {
  return (await findWorkspaceForUser(db, userId)) ?? ensureWorkspaceForOwner(db, userId)
}
