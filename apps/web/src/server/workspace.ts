import { toPublicError } from './public-errors'
import { ensureWorkspaceForOwner, findWorkspaceForUser, type Db, type WorkspaceInfo } from '@marketplace/db'

/**
 * The single workspace of the signed-in user, from `memberships` (never from client input). An owner created before workspaces
 * existed (or whose setup step failed after the user was created) has none yet: it is created here, idempotently. Only the owner can
 * be signed in (`user_single_owner`), so this never grants a workspace to anybody else; `ensureWorkspaceForOwner` also refuses a
 * second owner membership. Plain function so tests run it against real PostgreSQL.
 */
export async function resolveWorkspace(db: Db, userId: string): Promise<WorkspaceInfo> {
  return (await findWorkspaceForUser(db, userId)) ?? ensureWorkspaceForOwner(db, userId)
}

/**
 * The workspace step of `setupOwner`, AFTER the user exists: a failure must not turn a successful setup into an error (the owner
 * exists and is signed in), so it is logged redacted (error name and SQLSTATE only, via `toPublicError`) and swallowed;
 * `requireWorkspace` creates the workspace on the first data request. Returns whether the workspace was created now.
 */
export async function ensureWorkspaceAfterSetup(
  db: Db,
  userId: string,
  ensure: typeof ensureWorkspaceForOwner = ensureWorkspaceForOwner,
  log: (line: string) => void = console.error,
): Promise<boolean> {
  try {
    await ensure(db, userId)
    return true
  } catch (error) {
    toPublicError('setupOwner.ensureWorkspace', error, log)
    return false
  }
}
