import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb } from '@marketplace/db'
import { FilesystemStorage } from '@marketplace/storage'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAppQueryClient, createProductDetailCollection, createProductImagesCollection, createProductListCollection, createProductSession, listTotals,
  patchFromChanges, ProductConflictError, UNAUTHENTICATED_MESSAGE, type ProductApi,
} from '../src/collections'
import { deleteImageCore, listImagesCore, reorderImagesCore, setPrimaryImageCore, uploadProductImageCore } from '../src/server/images.core'
import {
  createProductCore, getProductCore, listProductAuditCore, listProductsCore, updateProductCore, type Ctx,
} from '../src/server/products.core'
import { auditListInput, createProductInput, listProductsInput, updateProductInput } from '../src/server/product-schemas'
import { fixture, resetAll, restoreSingleWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
const root = mkdtempSync(join(tmpdir(), 'mm-optimistic-'))
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(async () => {
  await restoreSingleWorkspace()
  rmSync(root, { recursive: true, force: true })
})

/**
 * The REAL collection wiring from src/collections.ts with the real data functions on real PostgreSQL in place of the HTTP server
 * functions. `gate` holds every write so the optimistic state is observed while the server has not answered yet; `fail` makes a
 * named call throw like a refused server function would.
 */
function api(gate?: Promise<void>, fail: Partial<Record<'update' | 'reorder' | 'primary' | 'delete', Error>> = {}): ProductApi {
  const held = async () => { await gate }
  return {
    list: (input) => listProductsCore(db, ctx, listProductsInput.parse(input)),
    get: (id) => getProductCore(db, ctx, id),
    update: async (input) => { await held(); if (fail.update) throw fail.update; return updateProductCore(db, ctx, updateProductInput.parse(input)) },
    listImages: (productId) => listImagesCore(db, ctx, productId),
    reorderImages: async (input) => { await held(); if (fail.reorder) throw fail.reorder; return reorderImagesCore(db, ctx, input) },
    setPrimaryImage: async (input) => { await held(); if (fail.primary) throw fail.primary; return setPrimaryImageCore(db, ctx, input) },
    deleteImage: async (input) => { await held(); if (fail.delete) throw fail.delete; return deleteImageCore(db, ctx, input) },
    listAudit: (input) => listProductAuditCore(db, ctx, auditListInput.parse(input)),
  }
}

const make = async (originalTitle: string, extra: object = {}) => (await createProductCore(db, ctx, createProductInput.parse({ originalTitle, currency: 'EUR', ...extra }))).product
const server = async (id: string) => (await getProductCore(db, ctx, id)).product

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))
  return { promise, release }
}

describe('optimistic product edits (TanStack DB) on real PostgreSQL', () => {
  it('shows the edit before the server answers, then keeps it once the server accepts it (version moves)', async () => {
    const product = await make('Lamp', { title: 'Old' })
    const hold = deferred()
    const collection = createProductListCollection({ queryClient: createAppQueryClient(() => {}), api: api(hold.promise), params: {} })
    await collection.preload()

    const tx = collection.update(product.id, (draft) => {
      draft.title = 'New title'
    })
    expect(collection.get(product.id)?.title).toBe('New title') // optimistic: the write is held
    expect(['completed', 'failed']).not.toContain(tx.state)
    expect((await server(product.id)).title).toBe('Old')

    hold.release()
    await tx.when('settled')
    expect(tx.state).toBe('completed')
    expect(collection.get(product.id)).toMatchObject({ title: 'New title', version: 2 }) // via the refetch
    expect((await server(product.id)).version).toBe(2)
  })

  it('rolls the edit back when the server answers version_conflict, carrying the latest product; other rows are untouched', async () => {
    const product = await make('Lamp', { title: 'Mine' })
    const bystander = await make('Vase', { title: 'Bystander' })
    const hold = deferred()
    const collection = createProductListCollection({ queryClient: createAppQueryClient(() => {}), api: api(hold.promise), params: {} })
    await collection.preload() // both rows at version 1

    await updateProductCore(db, ctx, updateProductInput.parse({ id: product.id, expectedVersion: 1, patch: { title: 'changed elsewhere' } })) // server now at 2

    const tx = collection.update(product.id, (draft) => {
      draft.title = 'my edit'
    })
    expect(collection.get(product.id)?.title).toBe('my edit')
    hold.release()
    const error = await tx.when('settled').then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(ProductConflictError)
    expect((error as ProductConflictError).latest).toMatchObject({ title: 'changed elsewhere', version: 2 })
    expect(tx.state).toBe('failed')
    expect(collection.get(product.id)).toMatchObject({ title: 'Mine', version: 1 }) // back to the held server values
    expect(collection.get(bystander.id)).toMatchObject({ title: 'Bystander', version: 1 })
    expect((await server(product.id)).title).toBe('changed elsewhere')
  })

  it('rolls back on any other server failure (validation, network) and leaves the server unchanged', async () => {
    const product = await make('Lamp', { title: 'Keep' })
    const collection = createProductDetailCollection({ queryClient: createAppQueryClient(() => {}), api: api(undefined, { update: new Error('network down') }), productId: product.id })
    await collection.preload()
    const tx = collection.update(product.id, (draft) => {
      draft.title = 'Lost'
      draft.location = 'Shelf'
    })
    await expect(tx.when('settled')).rejects.toThrow('network down')
    expect(collection.get(product.id)).toMatchObject({ title: 'Keep', location: null })
    expect(await server(product.id)).toMatchObject({ title: 'Keep', version: 1 })
  })

  it('sends only editable fields, with the version the editor loaded', async () => {
    expect(patchFromChanges({ title: 'x', onHand: 9, status: 'SOLD', version: 4, sku: 'P-9', defaultPrice: { minor: '5', currency: 'EUR' } })).toEqual({ title: 'x', defaultPrice: { minor: '5', currency: 'EUR' } })
    const product = await make('Lamp')
    const seen: unknown[] = []
    const base = api()
    const collection = createProductDetailCollection({ queryClient: createAppQueryClient(() => {}), api: { ...base, update: async (input) => { seen.push(input); return base.update(input) } }, productId: product.id })
    await collection.preload()
    await collection.update(product.id, (draft) => { draft.category = 'Home' }).when('settled')
    expect(seen).toEqual([{ id: product.id, expectedVersion: 1, patch: { category: 'Home' } }])
  })
})

describe('server-paginated list collection', () => {
  it('holds exactly the page the server returned for the params, with the total from the same response', async () => {
    for (let i = 1; i <= 7; i++) await make(`Item ${i}`, { category: i % 2 ? 'Odd' : 'Even' })
    const queryClient = createAppQueryClient(() => {})
    const params = { page: 2, pageSize: 3, sort: 'sku' as const, direction: 'asc' as const }
    const collection = createProductListCollection({ queryClient, api: api(), params })
    await collection.preload()
    expect([...collection.values()].map((p) => p.sku).sort()).toEqual(['P-4', 'P-5', 'P-6'])
    expect(listTotals(queryClient, params)).toEqual({ total: 7, pageCount: 3, page: 2, pageSize: 3 })
    const filtered = createProductListCollection({ queryClient, api: api(), params: { categories: ['Odd'], pageSize: 10 } })
    await filtered.preload()
    expect(filtered.size).toBe(4)
    expect(listTotals(queryClient, { categories: ['Odd'], pageSize: 10 })?.total).toBe(4)
  })
})

describe('image collection', () => {
  async function withImages() {
    const product = await make('Lamp')
    const storage = new FilesystemStorage(join(root, `s-${product.id}`))
    const ids: string[] = []
    for (const name of ['photo.jpg', 'photo.png', 'photo.webp']) ids.push((await uploadProductImageCore({ db, storage }, ctx, product.id, fixture(name))).image.id)
    return { product, ids }
  }

  it('sets the primary image optimistically and rolls back when the server refuses', async () => {
    const { product, ids } = await withImages()
    const hold = deferred()
    const ok = createProductImagesCollection({ queryClient: createAppQueryClient(() => {}), api: api(hold.promise), productId: product.id })
    await ok.preload()
    const tx = ok.update(ids[1]!, (d) => { d.isPrimary = true })
    expect(ok.get(ids[1]!)?.isPrimary).toBe(true)
    hold.release()
    await tx.when('settled')
    expect([...ok.values()].filter((i) => i.isPrimary).map((i) => i.id)).toEqual([ids[1]])

    const refused = createProductImagesCollection({ queryClient: createAppQueryClient(() => {}), api: api(undefined, { primary: new Error('refused') }), productId: product.id })
    await refused.preload()
    await expect(refused.update(ids[2]!, (d) => { d.isPrimary = true }).when('settled')).rejects.toThrow('refused')
    expect(refused.get(ids[2]!)?.isPrimary).toBe(false)
    expect(refused.get(ids[1]!)?.isPrimary).toBe(true)
  })

  it('reorders with one batch update (whole order sent) and rolls back on failure; deletes and rolls back on failure', async () => {
    const { product, ids } = await withImages()
    const queryClient = createAppQueryClient(() => {})
    const collection = createProductImagesCollection({ queryClient, api: api(), productId: product.id })
    await collection.preload()
    const order = [ids[2]!, ids[0]!, ids[1]!]
    await collection.update(order, (drafts) => { drafts.forEach((d, i) => { d.position = i }) }).when('settled')
    expect([...collection.values()].sort((a, b) => a.position - b.position).map((i) => i.id)).toEqual(order)
    expect((await listImagesCore(db, ctx, product.id)).images.map((i) => i.id)).toEqual(order)

    const failing = createProductImagesCollection({ queryClient: createAppQueryClient(() => {}), api: api(undefined, { reorder: new Error('no'), delete: new Error('nope') }), productId: product.id })
    await failing.preload()
    await expect(failing.update([order[0]!, order[1]!, order[2]!], (drafts) => { drafts.forEach((d, i) => { d.position = 2 - i }) }).when('settled')).rejects.toThrow('no')
    expect([...failing.values()].sort((a, b) => a.position - b.position).map((i) => i.id)).toEqual(order) // rolled back
    await expect(failing.delete(order[0]!).when('settled')).rejects.toThrow('nope')
    expect(failing.has(order[0]!)).toBe(true)

    await collection.delete(order[0]!).when('settled')
    expect(collection.has(order[0]!)).toBe(false)
    expect((await listImagesCore(db, ctx, product.id)).images).toHaveLength(2)
  })
})

describe('session scoping and the global 401 handler', () => {
  it('creates collections per session by key, disposes them all and clears the cache', async () => {
    const product = await make('Lamp')
    const session = createProductSession({ api: api(), onUnauthenticated: () => {} })
    const a = session.list({})
    expect(session.list({})).toBe(a) // memoised per params
    await a.preload()
    expect(a.size).toBe(1)
    expect(session.queryClient.getQueryCache().getAll().length).toBeGreaterThan(0)
    const b = session.list({ page: 2 })
    expect(b).not.toBe(a)
    expect(session.size()).toBe(1) // the previous list collection was evicted when the params changed
    await new Promise((r) => setTimeout(r, 10))
    expect(a.status).toBe('cleaned-up')
    for (let i = 0; i < 50; i++) { session.list({ page: i + 10 }); session.detail(`d-${i}`); session.images(`i-${i}`); session.audit(`a-${i}`) }
    expect(session.size()).toBe(1 + 5 + 5 + 3) // bounded: no unbounded growth
    await session.dispose()
    expect(session.queryClient.getQueryCache().getAll().length).toBe(0)
    expect(session.size()).toBe(0)
    expect(session.list({})).not.toBe(a) // a fresh collection after dispose (the next session starts clean)
    await session.dispose()
    void product
  })

  it('reports an expired session (message "unauthenticated") from a failing query or mutation once', async () => {
    await make('Lamp')
    let fired = 0
    const denied = new Error(UNAUTHENTICATED_MESSAGE)
    const base = api()
    const session = createProductSession({ api: { ...base, list: async () => { throw denied }, update: async () => { throw denied } }, onUnauthenticated: () => { fired++ } })
    await session.list({}).preload().catch(() => undefined)
    await new Promise((r) => setTimeout(r, 20))
    expect(fired).toBe(1)
    const qc = createAppQueryClient(() => { fired++ })
    await qc.fetchQuery({ queryKey: ['x'], queryFn: () => { throw new Error('other error') }, retry: false }).catch(() => undefined)
    expect(fired).toBe(1) // other errors do not count
    await qc.fetchQuery({ queryKey: ['y'], queryFn: () => { throw denied }, retry: false }).catch(() => undefined)
    expect(fired).toBe(2)
    await session.dispose()
    await getDb().execute(sql`select 1`)
  })
})
