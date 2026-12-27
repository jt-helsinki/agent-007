// Task E04a on real PostgreSQL: `getProductImageForAccount` only returns an image that lies in the workspace of the marketplace account. The schema allows one workspace
// in production (`workspaces_single`), so this file drops that index for its own run and ALWAYS restores it (the same arrangement as invariants.test.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { getProductImageForAccount } from '../src/index.ts'
import { productImages } from '../src/schema/index.ts'
import { allowSeveralWorkspaces, newAccount, newProduct, newWorkspace, openDb, resetTables, restoreSingleWorkspace } from './helpers.ts'

const { db, pool, close } = openDb()
beforeAll(() => allowSeveralWorkspaces(pool))
afterAll(async () => {
  await resetTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(() => resetTables(pool))

async function image(workspaceId: string) {
  const product = await newProduct(db, workspaceId)
  const [row] = await db.insert(productImages).values({ workspaceId, productId: product.id, storageKey: `k-${product.id}`, sha256: 'a'.repeat(64), mime: 'image/png', bytes: 1, uploadState: 'uploaded' }).returning()
  return row!
}

describe('getProductImageForAccount', () => {
  it('returns the image for an account of the same workspace', async () => {
    const ws = await newWorkspace(db)
    const acc = await newAccount(db, ws.id)
    const img = await image(ws.id)
    expect((await getProductImageForAccount(db, acc.id, img.id))?.id).toBe(img.id)
  })

  it("answers null for an image of another workspace, as for an unknown id (the account's workspace decides, never the image's)", async () => {
    const mine = await newWorkspace(db)
    const other = await newWorkspace(db)
    const acc = await newAccount(db, mine.id)
    const foreign = await image(other.id)
    expect(await getProductImageForAccount(db, acc.id, foreign.id)).toBeNull()
    expect(await getProductImageForAccount(db, acc.id, '00000000-0000-4000-8000-000000000000')).toBeNull()
  })

  it('answers null for an unknown account', async () => {
    const ws = await newWorkspace(db)
    const img = await image(ws.id)
    expect(await getProductImageForAccount(db, '00000000-0000-4000-8000-000000000000', img.id)).toBeNull()
  })
})
