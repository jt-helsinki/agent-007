import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { truncateAllPublicTables } from '@marketplace/db/testing'
import { ensureWorkspaceForOwner, getDb, schema, type WorkspaceInfo } from '@marketplace/db'
import type { Ctx } from '../src/server/products.core'
import { bootstrapAuth, owner } from './auth-test-helpers'
import { openTestDb } from './test-db'

/** Empties every public table (users, sessions, workspaces, products, audit...). */
export async function resetAll() {
  const { pool, close } = openTestDb()
  try {
    await truncateAllPublicTables(pool)
  } finally {
    await close()
  }
}

/** The owner (one user: `user_single_owner`) with their workspace, exactly as `setupOwner` + `requireWorkspace` produce it. */
export async function seedOwner(): Promise<Ctx & { user: { id: string; email: string } }> {
  const created = await bootstrapAuth.api.signUpEmail({ body: owner })
  const workspace = await ensureWorkspaceForOwner(getDb(), created.user.id)
  return { userId: created.user.id, workspace, user: { id: created.user.id, email: owner.email } }
}

/** A second workspace for the cross-workspace tests: the single-workspace index is dropped for the duration (see `restoreSingleWorkspace`). */
export async function secondWorkspace(): Promise<WorkspaceInfo> {
  await getDb().execute(sql`drop index if exists workspaces_single`)
  const [row] = await getDb().insert(schema.workspaces).values({ name: 'Other workspace' }).returning()
  return { id: row!.id, name: row!.name, defaultCurrency: null, timezone: null }
}
export const restoreSingleWorkspace = async () => {
  await resetAll()
  await getDb().execute(sql`create unique index if not exists workspaces_single on workspaces ((true))`)
}

const fixtures = join(__dirname, '../../../packages/storage/test/fixtures')
export const fixture = (name: string) => new Uint8Array(readFileSync(join(fixtures, name)))
