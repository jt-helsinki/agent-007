// The local mirror of a Clerk user (task H12, decision #158). Clerk proves WHO is signing in; this file turns that into the local `user` row (the uuid every other table
// references) and a membership of the single workspace. Anyone Clerk lets in is authorised (the owner keeps sign-ups closed in Clerk); the first person becomes the
// workspace `owner`, everyone after is an `operator` (the code has no role checks: both can do everything). No Clerk call happens here: the caller passes what Clerk
// said, and passes ONLY a verified e-mail address, because a user without a Clerk id is linked to an existing row by that address.
import { and, eq, sql } from 'drizzle-orm'
import type { Db, DbOrTx } from './client.ts'
import { ADVISORY_LOCKS } from './locks.ts'
import { memberships, user, workspaces } from './schema/index.ts'

export type ClerkIdentity = {
  /** Clerk's user id, `user_...`. */
  clerkUserId: string
  /** A VERIFIED e-mail address of the person (the caller refuses a user without one). */
  email: string
  name?: string | null
}

export type MirroredUser = { id: string; email: string }

export type ClerkMirrorErrorCode = 'invalid_identity' | 'email_in_use'

/** Fixed codes only: never an e-mail address or a Clerk id in the message. */
export class ClerkMirrorError extends Error {
  readonly code: ClerkMirrorErrorCode
  constructor(code: ClerkMirrorErrorCode) {
    super(code)
    this.name = 'ClerkMirrorError'
    this.code = code
  }
}

const CLERK_ID = /^user_[A-Za-z0-9]{8,64}$/
const EMAIL = /^[^\s@]+@[^\s@]+$/
const MAX_EMAIL = 254
const MAX_NAME = 100

export const normaliseEmail = (email: string): string => email.trim().toLowerCase()

/** A display name: the given one, else the part of the address before `@`. */
const nameOf = (identity: ClerkIdentity, email: string): string => {
  const given = (identity.name ?? '').trim().slice(0, MAX_NAME)
  return given === '' ? email.slice(0, email.indexOf('@')).slice(0, MAX_NAME) : given
}

/**
 * Makes sure the Clerk user has a local row and a membership, and returns the row. Idempotent and safe to run concurrently (a transaction-level advisory lock; the
 * unique indexes remain the last line of defence):
 *  1. a row with this Clerk id exists: it is returned (its address follows Clerk's when no other row has the new one);
 *  2. else a row with this (verified) address and NO Clerk id exists, for example the owner created before Clerk: it is LINKED to the Clerk id;
 *  3. else a new row is created. An address that already belongs to a DIFFERENT Clerk id is refused (`email_in_use`).
 * Then the membership: the first person is the workspace `owner`, every other one an `operator`.
 */
export async function mirrorClerkUser(db: Db, identity: ClerkIdentity): Promise<MirroredUser> {
  const email = normaliseEmail(identity.email)
  if (!CLERK_ID.test(identity.clerkUserId) || email.length > MAX_EMAIL || !EMAIL.test(email)) throw new ClerkMirrorError('invalid_identity')
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${ADVISORY_LOCKS.clerkMirror})`)
    const row = await findOrCreateRow(tx, identity.clerkUserId, email, nameOf(identity, email))
    await ensureMembership(tx, row.id)
    return row
  })
}

async function findOrCreateRow(tx: DbOrTx, clerkUserId: string, email: string, name: string): Promise<MirroredUser> {
  const [byClerk] = await tx.select({ id: user.id, email: user.email }).from(user).where(eq(user.clerkUserId, clerkUserId))
  if (byClerk) {
    // Clerk's address changed: follow it, unless a row already has it (this very row when nothing changed, or another person: an address is unique, and the
    // Clerk id is what identifies the person).
    // Stryker disable next-line ObjectLiteral: only the presence of a row is read, so selecting no column gives the same answer
    const [taken] = await tx.select({ id: user.id }).from(user).where(sql`lower(${user.email}) = ${email}`)
    if (taken) return byClerk
    await tx.update(user).set({ email }).where(eq(user.id, byClerk.id))
    return { id: byClerk.id, email }
  }
  const [byEmail] = await tx
    .select({ id: user.id, email: user.email, clerkUserId: user.clerkUserId })
    .from(user)
    .where(sql`lower(${user.email}) = ${email}`)
  if (byEmail) {
    if (byEmail.clerkUserId !== null) throw new ClerkMirrorError('email_in_use')
    await tx.update(user).set({ clerkUserId }).where(eq(user.id, byEmail.id))
    return { id: byEmail.id, email: byEmail.email }
  }
  const [created] = await tx.insert(user).values({ name, email, emailVerified: true, clerkUserId }).returning({ id: user.id, email: user.email })
  return created!
}

/**
 * The first person in the single workspace is its owner; everyone else is an operator. Creates the workspace when none exists. Idempotent: a person who already
 * has a membership keeps it, because the insert below does nothing on the unique (workspace, user) pair.
 */
async function ensureMembership(tx: DbOrTx, userId: string): Promise<void> {
  let [workspace] = await tx.select({ id: workspaces.id }).from(workspaces).limit(1)
  if (!workspace) [workspace] = await tx.insert(workspaces).values({ name: 'Marketplace' }).returning({ id: workspaces.id })
  // Stryker disable next-line ObjectLiteral: only the presence of a row is read, so selecting no column gives the same answer
  const [owner] = await tx.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.workspaceId, workspace!.id), eq(memberships.role, 'owner')))
  await tx
    .insert(memberships)
    .values({ workspaceId: workspace!.id, userId, role: owner ? 'operator' : 'owner' })
    .onConflictDoNothing()
}
