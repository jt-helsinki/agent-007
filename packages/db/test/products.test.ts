import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { money } from '@marketplace/domain'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  addProductImage, createProduct, deleteProductImage, ensureWorkspaceForOwner, getProduct, getProductImage, imageVariantsSchema, inventoryLedgerSum, listAudit,
  listProductFacets, listProductImages, listProducts, nextSku, parseImageVariants, ProductError, recordAudit, redactChange, reorderProductImages,
  isSecretKey, schema as s, setImageDerivatives, setPrimaryImage, updateProduct, type CreateProductInput, type ProductRow,
} from '../src/index.ts'
import { allowSeveralWorkspaces, newProduct, newUser, newWorkspace, openDb, resetTables, restoreSingleWorkspace } from './helpers.ts'

// Several workspaces are needed for the scope tests: the single-workspace index is dropped here and ALWAYS restored in afterAll.
const { db, pool, close } = openDb(undefined, 20)
beforeAll(() => allowSeveralWorkspaces(pool))
afterAll(async () => {
  await resetTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(() => resetTables(pool))

async function setup() {
  const ws = await newWorkspace(db)
  // user_single_owner allows ONE user: every workspace in this file shares it.
  const user = (await db.select().from(s.user).limit(1))[0] ?? (await newUser(db))
  const base = { workspaceId: ws.id, actorUserId: user.id }
  return { ws, user, base }
}
const create = (base: { workspaceId: string; actorUserId: string }, over: Partial<Omit<CreateProductInput, 'actor' | 'actorUserId'>> = {}) =>
  createProduct(db, { ...base, originalTitle: 'Brass candle holder', currency: 'EUR', ...over })

const auditOf = (productId: string) => pool.query(`select action, change, actor_user_id from audit_logs where target_id = $1 order by occurred_at, id`, [productId]).then((r) => r.rows)

describe('workspace and owner membership', () => {
  it('creates the single workspace and the owner membership once, idempotently, also under concurrency', async () => {
    await restoreSingleWorkspace(pool)
    try {
      const user = await newUser(db)
      const results = await Promise.all(Array.from({ length: 6 }, () => ensureWorkspaceForOwner(db, user.id)))
      expect(new Set(results.map((r) => r.id)).size).toBe(1)
      expect((await pool.query('select count(*)::int as n from workspaces')).rows[0].n).toBe(1)
      expect((await pool.query(`select role from memberships where user_id = $1`, [user.id])).rows).toEqual([{ role: 'owner' }])
      expect((await ensureWorkspaceForOwner(db, user.id)).id).toBe(results[0]!.id)
    } finally {
      await resetTables(pool)
      await allowSeveralWorkspaces(pool)
    }
  })
})

describe('createProduct', () => {
  it('creates an UNLISTED draft with a generated per-workspace SKU sequence and an audit event', async () => {
    const { base, user } = await setup()
    const a = await create(base, { cost: money(250n, 'EUR'), defaultPrice: money(1999n, 'EUR') })
    const b = await create(base)
    expect([a.sku, b.sku]).toEqual(['P-1', 'P-2'])
    expect(a).toMatchObject({ status: 'UNLISTED', reviewStatus: 'draft', version: 1, onHand: 0, costMinor: 250n, defaultPriceMinor: 1999n, currency: 'EUR' })
    const events = await auditOf(a.id)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ action: 'product.create', actor_user_id: user.id })
    expect(events[0].change).toMatchObject({ sku: 'P-1', defaultPrice: { minor: '1999', currency: 'EUR' }, initialStock: 0 })
  })

  it('numbers SKUs per workspace and never duplicates them under concurrent creation', async () => {
    const { base } = await setup()
    const other = await setup()
    const made = await Promise.all(Array.from({ length: 10 }, () => create(base)))
    expect(new Set(made.map((p) => p.sku)).size).toBe(10)
    expect(made.map((p) => p.sku).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `P-${i + 1}`).sort())
    expect((await create(other.base)).sku).toBe('P-1')
  })

  it('skips a generated number whose SKU the user already typed in, and refuses a duplicate typed SKU', async () => {
    const { base } = await setup()
    await create(base, { sku: 'P-1' })
    expect((await create(base)).sku).toBe('P-2')
    await expect(create(base, { sku: 'P-2' })).rejects.toMatchObject({ code: 'sku_taken' })
    await expect(create(base, { sku: 'P-2' })).rejects.toBeInstanceOf(ProductError)
  })

  it('puts initial stock on the ledger as an initial_stock movement (never a direct stock insert)', async () => {
    const { base, ws } = await setup()
    const p = await create(base, { initialStock: 7 })
    expect(p.onHand).toBe(7)
    const { rows } = await pool.query(`select reason, on_hand_delta, reserved_delta from inventory_movements where product_id = $1`, [p.id])
    expect(rows).toEqual([{ reason: 'initial_stock', on_hand_delta: 7, reserved_delta: 0 }])
    expect(await inventoryLedgerSum(db, { workspaceId: ws.id, productId: p.id })).toMatchObject({ onHand: 7 })
    expect(p.status).toBe('UNLISTED')
    // No ledger row for zero stock.
    const empty = await create(base)
    expect((await pool.query(`select count(*)::int as n from inventory_movements where product_id = $1`, [empty.id])).rows[0].n).toBe(0)
  })

  it('needs a currency from the input, the prices or the workspace default, and refuses mixed currencies', async () => {
    const { base } = await setup()
    await expect(createProduct(db, { ...base, originalTitle: 'x' })).rejects.toMatchObject({ code: 'currency_required' })
    expect((await createProduct(db, { ...base, originalTitle: 'x', workspaceDefaultCurrency: 'SEK' })).currency).toBe('SEK')
    expect((await createProduct(db, { ...base, originalTitle: 'x', defaultPrice: money(100n, 'USD') })).currency).toBe('USD')
    await expect(create(base, { currency: 'EUR', defaultPrice: money(100n, 'USD') })).rejects.toMatchObject({ code: 'currency_mismatch' })
  })

  it('rolls everything back when the audit event cannot be written (same transaction): no product, no movement, no SKU number used', async () => {
    const { base, ws } = await setup()
    await expect(createProduct(db, { workspaceId: ws.id, actorUserId: randomUUID(), originalTitle: 'x', currency: 'EUR', initialStock: 3 })).rejects.toBeDefined()
    expect((await pool.query('select count(*)::int as n from products')).rows[0].n).toBe(0)
    expect((await pool.query('select count(*)::int as n from inventory_movements')).rows[0].n).toBe(0)
    expect((await pool.query('select count(*)::int as n from audit_logs')).rows[0].n).toBe(0)
    expect((await create(base)).sku).toBe('P-1') // the counter was rolled back too
  })
})

describe('updateProduct (optimistic concurrency)', () => {
  it('applies the patch, bumps the version once and audits each changed field with before and after', async () => {
    const { base, user } = await setup()
    const p = await create(base, { title: 'Old', defaultPrice: money(1000n, 'EUR') })
    const r = await updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { title: 'New', defaultPrice: money(1200n, 'EUR'), location: 'Shelf 2' } })
    expect(r.kind).toBe('updated')
    if (r.kind !== 'updated') return
    expect(r.product).toMatchObject({ title: 'New', defaultPriceMinor: 1200n, location: 'Shelf 2', version: 2 })
    expect(r.classification).toMatchObject({ kind: 'material', invalidatesApproval: true })
    const events = await auditOf(p.id)
    expect(events.map((e) => e.action)).toEqual(['product.create', 'product.update'])
    expect(events[1].actor_user_id).toBe(user.id)
    expect(events[1].change).toMatchObject({
      versionFrom: 1, versionTo: 2, editKind: 'material',
      fields: { title: { from: 'Old', to: 'New' }, defaultPrice: { from: { minor: '1000', currency: 'EUR' }, to: { minor: '1200', currency: 'EUR' } }, location: { from: null, to: 'Shelf 2' } },
    })
    expect(Object.keys(events[1].change.fields).sort()).toEqual(['defaultPrice', 'location', 'title'])
  })

  it('a non-material edit bumps the version but is classified as not invalidating approval; stock never bumps it', async () => {
    const { base } = await setup()
    const p = await create(base, { initialStock: 2 })
    const r = await updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { location: 'A1', cost: money(5n, 'EUR') } })
    expect(r).toMatchObject({ kind: 'updated', classification: { kind: 'non_material', bumpsVersion: true, invalidatesApproval: false } })
    expect((await getProduct(db, base.workspaceId, p.id))?.version).toBe(2) // the initial stock movement did not bump it either (it was 1 before)
  })

  it('returns the latest row and changes nothing on a stale version', async () => {
    const { base } = await setup()
    const p = await create(base, { title: 'A' })
    await updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { title: 'B' } })
    const stale = await updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { title: 'C' } })
    expect(stale).toMatchObject({ kind: 'conflict', latest: { title: 'B', version: 2 } })
    expect((await getProduct(db, base.workspaceId, p.id))?.title).toBe('B')
    expect(await auditOf(p.id)).toHaveLength(2) // create + the one successful update
  })

  it('lets exactly one of two concurrent updates with the same expected version win', async () => {
    const { base } = await setup()
    const p = await create(base, { title: 'A' })
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { title: `edit ${i}` } })),
    )
    expect(results.filter((r) => r.kind === 'updated')).toHaveLength(1)
    expect(results.filter((r) => r.kind === 'conflict')).toHaveLength(5)
    const row = await getProduct(db, base.workspaceId, p.id)
    expect(row?.version).toBe(2)
    expect((await auditOf(p.id)).filter((e) => e.action === 'product.update')).toHaveLength(1)
  })

  it('writes nothing for a patch that changes nothing, and refuses an unknown product', async () => {
    const { base } = await setup()
    const p = await create(base, { title: 'Same', keywords: ['a', 'b'], attributes: { color: 'red', size: 3 } })
    const r = await updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { title: 'Same', keywords: ['a', 'b'], attributes: { size: 3, color: 'red' } } })
    expect(r.kind).toBe('unchanged')
    expect((await getProduct(db, base.workspaceId, p.id))?.version).toBe(1)
    expect(await auditOf(p.id)).toHaveLength(1)
    await expect(updateProduct(db, { ...base, id: randomUUID(), expectedVersion: 1, patch: { title: 'x' } })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('changes the currency only together with every money amount', async () => {
    const { base } = await setup()
    const p = await create(base, { defaultPrice: money(1000n, 'EUR') })
    await expect(updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { currency: 'USD' } })).rejects.toMatchObject({ code: 'currency_mismatch' })
    await expect(updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { defaultPrice: money(5n, 'USD') } })).rejects.toMatchObject({ code: 'currency_mismatch' })
    const ok = await updateProduct(db, { ...base, id: p.id, expectedVersion: 1, patch: { currency: 'USD', defaultPrice: money(1100n, 'USD') } })
    expect(ok).toMatchObject({ kind: 'updated', product: { currency: 'USD', defaultPriceMinor: 1100n } })
  })

  it('rolls the update back when its audit event cannot be written', async () => {
    const { base } = await setup()
    const p = await create(base, { title: 'A' })
    await expect(updateProduct(db, { workspaceId: base.workspaceId, actorUserId: randomUUID(), id: p.id, expectedVersion: 1, patch: { title: 'B' } })).rejects.toBeDefined()
    expect(await getProduct(db, base.workspaceId, p.id)).toMatchObject({ title: 'A', version: 1 })
    expect(await auditOf(p.id)).toHaveLength(1)
  })

  it('cannot touch another workspace\'s product', async () => {
    const a = await setup()
    const b = await setup()
    const p = await create(a.base, { title: 'mine' })
    await expect(updateProduct(db, { ...b.base, id: p.id, expectedVersion: 1, patch: { title: 'stolen' } })).rejects.toMatchObject({ code: 'not_found' })
    expect(await getProduct(db, b.base.workspaceId, p.id)).toBeNull()
    expect((await getProduct(db, a.base.workspaceId, p.id))?.title).toBe('mine')
  })
})

describe('listProducts (server-side search, filters, sort, pagination)', () => {
  async function seed() {
    const { base, ws } = await setup()
    const rows: ProductRow[] = []
    const make = async (over: Partial<Parameters<typeof createProduct>[1]>) => { rows.push(await create(base, over)); return rows.at(-1)! }
    await make({ originalTitle: 'Brass candle holder', category: 'Home', condition: 'used', keywords: ['brass', 'vintage'], defaultPrice: money(2500n, 'EUR'), initialStock: 3 })
    await make({ originalTitle: 'Blue vase', title: 'Ceramic Blue Vase', category: 'Home', condition: 'new', defaultPrice: money(1500n, 'EUR'), initialStock: 1 })
    await make({ originalTitle: 'Leather boots 50%_off', category: 'Clothing', condition: 'used' })
    await make({ originalTitle: 'Zebra print scarf', category: 'Clothing', condition: 'new', defaultPrice: money(900n, 'EUR'), initialStock: 10 })
    return { base, ws, rows }
  }

  it('returns the total and disjoint, complete pages in a stable order, even with equal sort keys', async () => {
    const { base, ws } = await setup()
    for (let i = 0; i < 23; i++) await create(base, { originalTitle: `Item ${i}`, category: 'Same' }) // identical category; created_at may even tie
    const seen: string[] = []
    for (const page of [1, 2, 3]) {
      const r = await listProducts(db, ws.id, { page, pageSize: 10, sort: 'created', direction: 'desc' })
      expect(r.total).toBe(23)
      seen.push(...r.items.map((i) => i.id))
    }
    expect(seen).toHaveLength(23)
    expect(new Set(seen).size).toBe(23)
    const again: string[] = []
    for (const page of [1, 2, 3]) again.push(...(await listProducts(db, ws.id, { page, pageSize: 10, sort: 'created', direction: 'desc' })).items.map((i) => i.id))
    expect(again).toEqual(seen)
    expect((await listProducts(db, ws.id, { page: 4, pageSize: 10 })).items).toEqual([])
    // Equal sort key everywhere: the id tie-break keeps pages disjoint.
    const tied: string[] = []
    for (const page of [1, 2, 3]) tied.push(...(await listProducts(db, ws.id, { page, pageSize: 10, sort: 'price' })).items.map((i) => i.id))
    expect(new Set(tied).size).toBe(23)
  })

  it('searches SKU, title, original title and keywords server-side, case-insensitively, all words required, LIKE characters literal', async () => {
    const { ws, rows } = await seed()
    const ids = async (search: string) => (await listProducts(db, ws.id, { search })).items.map((i) => i.originalTitle).sort()
    expect(await ids('BRASS')).toEqual(['Brass candle holder'])
    expect(await ids('vintage')).toEqual(['Brass candle holder']) // keyword
    expect(await ids('ceramic')).toEqual(['Blue vase']) // approved title only
    expect(await ids(rows[3]!.sku.toLowerCase())).toEqual(['Zebra print scarf']) // SKU
    expect(await ids('brass vintage')).toEqual(['Brass candle holder'])
    expect(await ids('brass zebra')).toEqual([])
    expect(await ids('50%_off')).toEqual(['Leather boots 50%_off'])
    expect(await ids('%')).toEqual(['Leather boots 50%_off']) // a literal percent sign, not "everything"
    expect(await ids('_')).toEqual(['Leather boots 50%_off'])
    expect((await listProducts(db, ws.id, { search: 'brass' })).total).toBe(1)
    expect(await ids("x'; drop table products; --")).toEqual([]) // parameterised
    expect((await listProducts(db, ws.id, {})).total).toBe(4)
  })

  it('filters by status, category, condition and review state and combines them', async () => {
    const { ws, rows, base } = await seed()
    await pool.query(`update products set review_status = 'needs_review' where id = $1`, [rows[0]!.id])
    await pool.query(`update products set status = 'LISTED' where id = $1`, [rows[1]!.id])
    const titles = async (q: Parameters<typeof listProducts>[2]) => (await listProducts(db, ws.id, q)).items.map((i) => i.originalTitle).sort()
    expect(await titles({ categories: ['Clothing'] })).toEqual(['Leather boots 50%_off', 'Zebra print scarf'])
    expect(await titles({ conditions: ['new'] })).toEqual(['Blue vase', 'Zebra print scarf'])
    expect(await titles({ statuses: ['LISTED'] })).toEqual(['Blue vase'])
    expect(await titles({ reviewStatuses: ['needs_review'] })).toEqual(['Brass candle holder'])
    expect(await titles({ categories: ['Home'], conditions: ['used'] })).toEqual(['Brass candle holder'])
    expect(await titles({ categories: ['Home', 'Clothing'], statuses: ['UNLISTED'], search: 'zebra' })).toEqual(['Zebra print scarf'])
    expect((await listProducts(db, ws.id, { categories: ['Clothing'] })).total).toBe(2)
    // archived products are hidden unless asked for
    await pool.query(`update products set archived_at = now() where id = $1`, [rows[2]!.id])
    expect(await titles({ categories: ['Clothing'] })).toEqual(['Zebra print scarf'])
    expect(await titles({ categories: ['Clothing'], archived: 'only' })).toEqual(['Leather boots 50%_off'])
    expect(await titles({ categories: ['Clothing'], archived: 'include' })).toHaveLength(2)
    expect(await listProductFacets(db, ws.id)).toEqual({ categories: ['Clothing', 'Home'], conditions: ['new', 'used'] })
    void base
  })

  it('sorts by title, SKU (natural), price (nulls last), stock and update time, in both directions', async () => {
    const { base, ws } = await setup()
    for (let i = 0; i < 12; i++) await create(base, { originalTitle: `T${String.fromCharCode(97 + i)}` })
    const skus = (await listProducts(db, ws.id, { sort: 'sku', direction: 'asc', pageSize: 100 })).items.map((i) => i.sku)
    expect(skus).toEqual(Array.from({ length: 12 }, (_, i) => `P-${i + 1}`)) // P-2 before P-10
    expect((await listProducts(db, ws.id, { sort: 'sku', direction: 'desc', pageSize: 3 })).items.map((i) => i.sku)).toEqual(['P-12', 'P-11', 'P-10'])
    expect((await listProducts(db, ws.id, { sort: 'title', direction: 'desc', pageSize: 2 })).items.map((i) => i.originalTitle)).toEqual(['Tl', 'Tk'])

    const seeded = await seed()
    const titles = async (q: Parameters<typeof listProducts>[2]) => (await listProducts(db, seeded.ws.id, q)).items.map((i) => i.originalTitle)
    expect(await titles({ sort: 'price', direction: 'asc' })).toEqual(['Zebra print scarf', 'Blue vase', 'Brass candle holder', 'Leather boots 50%_off'])
    expect(await titles({ sort: 'price', direction: 'desc' })).toEqual(['Brass candle holder', 'Blue vase', 'Zebra print scarf', 'Leather boots 50%_off'])
    expect((await titles({ sort: 'stock', direction: 'desc' }))[0]).toBe('Zebra print scarf')
    expect((await titles({ sort: 'title', direction: 'asc' }))[0]).toBe('Brass candle holder') // "Brass" < "Ceramic Blue Vase" < "Leather" < "Zebra"
    await pool.query(`update products set location = 'x' where id = $1`, [seeded.rows[0]!.id])
    expect((await titles({ sort: 'updated', direction: 'desc' }))[0]).toBe('Brass candle holder')
  })

  it('carries the primary image id and the image count, and caps the page size', async () => {
    const { base, ws } = await setup()
    const p = await create(base)
    const imageId = randomUUID()
    await addProductImage(db, { ...base, productId: p.id, imageId, storageKey: `originals/${ws.id}/${p.id}/${imageId}.jpg`, sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: 10, uploadState: 'uploaded', variants: [] })
    const r = await listProducts(db, ws.id, { pageSize: 5000 })
    expect(r.pageSize).toBe(100)
    expect(r.items[0]).toMatchObject({ primaryImageId: imageId, imageCount: 1 })
  })

  it('never returns, counts or facets another workspace\'s products', async () => {
    const a = await seed()
    const b = await setup()
    await create(b.base, { originalTitle: 'Foreign brass', category: 'Secret' })
    expect((await listProducts(db, a.ws.id, { search: 'foreign' })).total).toBe(0)
    expect((await listProducts(db, a.ws.id, {})).total).toBe(4)
    expect((await listProducts(db, b.ws.id, {})).items.map((i) => i.originalTitle)).toEqual(['Foreign brass'])
    expect((await listProductFacets(db, a.ws.id)).categories).not.toContain('Secret')
    expect(await getProduct(db, a.ws.id, (await listProducts(db, b.ws.id, {})).items[0]!.id)).toBeNull()
  })
})

describe('product images', () => {
  const add = async (base: { workspaceId: string; actorUserId: string }, productId: string, over: Partial<Parameters<typeof addProductImage>[1]> = {}) => {
    const imageId = randomUUID()
    return addProductImage(db, {
      ...base, productId, imageId, storageKey: `originals/${base.workspaceId}/${productId}/${imageId}.jpg`, sha256: 'b'.repeat(64), mime: 'image/jpeg', bytes: 100,
      uploadState: 'uploaded', variants: [], ...over,
    })
  }

  it('appends in order, makes the first image primary, bumps the version and audits', async () => {
    const { base, ws } = await setup()
    const p = await create(base)
    const one = await add(base, p.id)
    const two = await add(base, p.id)
    expect([one.image.position, one.image.isPrimary, two.image.position, two.image.isPrimary]).toEqual([0, true, 1, false])
    expect(two.productVersion).toBe(3)
    expect((await auditOf(p.id)).map((e) => e.action)).toEqual(['product.create', 'product.image.add', 'product.image.add'])
    expect((await listProductImages(db, ws.id, p.id)).map((i) => i.id)).toEqual([one.image.id, two.image.id])
  })

  it('caps the number of images, refuses an unknown product, and rolls the row back when the audit fails', async () => {
    const { base } = await setup()
    const p = await create(base)
    await add(base, p.id, { maxImages: 1 })
    await expect(add(base, p.id, { maxImages: 1 })).rejects.toMatchObject({ code: 'too_many_images' })
    await expect(add(base, randomUUID())).rejects.toMatchObject({ code: 'not_found' })
    await expect(add({ ...base, actorUserId: randomUUID() }, p.id)).rejects.toBeDefined()
    expect((await pool.query('select count(*)::int as n from product_images')).rows[0].n).toBe(1)
    expect((await getProduct(db, base.workspaceId, p.id))?.version).toBe(2)
  })

  it('sets the primary image (one at a time), reorders, and refuses a stale or foreign id set', async () => {
    const { base, ws } = await setup()
    const p = await create(base)
    const [a, b, c] = [await add(base, p.id), await add(base, p.id), await add(base, p.id)]
    const ids = [a, b, c].map((x) => x.image.id)
    const primary = await setPrimaryImage(db, { ...base, productId: p.id, imageId: ids[2]! })
    expect(primary.images.filter((i) => i.isPrimary).map((i) => i.id)).toEqual([ids[2]])
    const re = await reorderProductImages(db, { ...base, productId: p.id, orderedImageIds: [ids[2]!, ids[0]!, ids[1]!] })
    expect(re.images.map((i) => i.id)).toEqual([ids[2], ids[0], ids[1]])
    expect(re.images.map((i) => i.position)).toEqual([0, 1, 2])
    expect(re.images.find((i) => i.isPrimary)?.id).toBe(ids[2])
    const versionBefore = re.productVersion
    for (const bad of [[ids[0]!, ids[1]!], [ids[0]!, ids[0]!, ids[1]!], [ids[0]!, ids[1]!, randomUUID()], [ids[0]!, ids[1]!, ids[2]!, randomUUID()]]) {
      await expect(reorderProductImages(db, { ...base, productId: p.id, orderedImageIds: bad })).rejects.toMatchObject({ code: 'image_set_mismatch' })
    }
    expect((await reorderProductImages(db, { ...base, productId: p.id, orderedImageIds: re.images.map((i) => i.id) })).productVersion).toBe(versionBefore) // no-op writes nothing
    await expect(setPrimaryImage(db, { ...base, productId: p.id, imageId: randomUUID() })).rejects.toMatchObject({ code: 'not_found' })
    const events = (await auditOf(p.id)).map((e) => e.action)
    expect(events.filter((a) => a === 'product.image.reorder')).toHaveLength(1)
    expect(events).toContain('product.image.set_primary')
    void ws
  })

  it('deletes the row only, promotes the next image to primary and renumbers; scoped by workspace', async () => {
    const a = await setup()
    const b = await setup()
    const p = await create(a.base)
    const [first, second, third] = [await add(a.base, p.id), await add(a.base, p.id), await add(a.base, p.id)]
    await expect(deleteProductImage(db, { ...b.base, productId: p.id, imageId: first.image.id })).rejects.toMatchObject({ code: 'not_found' })
    const r = await deleteProductImage(db, { ...a.base, productId: p.id, imageId: first.image.id })
    expect(r.removed.id).toBe(first.image.id)
    expect(r.images.map((i) => [i.id, i.position, i.isPrimary])).toEqual([[second.image.id, 0, true], [third.image.id, 1, false]])
    const last = (await auditOf(p.id)).at(-1)
    expect(last).toMatchObject({ action: 'product.image.delete' })
    expect(last.change).toMatchObject({ imageId: first.image.id, wasPrimary: true, filesKept: true })
    expect(JSON.stringify(last.change)).not.toContain('originals/') // no storage path in the audit
  })

  it('looks an image up by id AND workspace: another workspace gets nothing (the serve route lookup)', async () => {
    const a = await setup()
    const b = await setup()
    const p = await create(a.base)
    const img = await add(a.base, p.id)
    expect((await getProductImage(db, a.base.workspaceId, img.image.id))?.id).toBe(img.image.id)
    expect(await getProductImage(db, b.base.workspaceId, img.image.id)).toBeNull()
    expect(await getProductImage(db, a.base.workspaceId, randomUUID())).toBeNull()
  })

  it('deletes an image a Telegram file points at: the file row is detached and marked failed (image_deleted), never re-downloaded', async () => {
    const { base, ws } = await setup()
    const p = await create(base)
    const img = await add(base, p.id)
    const [sub] = await db.insert(s.telegramSubmissions).values({ workspaceId: ws.id, chatId: 1n, senderId: 2n }).returning()
    const [msg] = await db.insert(s.telegramMessages).values({ workspaceId: ws.id, submissionId: sub!.id, updateId: 1n, chatId: 1n, messageId: 1n }).returning()
    await db.insert(s.telegramFiles).values({ workspaceId: ws.id, messageId: msg!.id, fileId: 'f', productImageId: img.image.id })
    await deleteProductImage(db, { ...base, productId: p.id, imageId: img.image.id })
    expect(await listProductImages(db, ws.id, p.id)).toHaveLength(0)
    const [file] = await db.select().from(s.telegramFiles).where(eq(s.telegramFiles.workspaceId, ws.id))
    expect(file).toMatchObject({ productImageId: null, downloadState: 'failed', lastError: 'image_deleted' })
  })
})

describe('audit history', () => {
  it('is scoped by workspace and target, newest first, paginated with a total, with the actor name', async () => {
    const { base, user } = await setup()
    const other = await setup()
    const p = await create(base, { title: 'v0' })
    for (let i = 1; i <= 4; i++) await updateProduct(db, { ...base, id: p.id, expectedVersion: i, patch: { title: `v${i}` } })
    const q = await create(other.base)
    const page1 = await listAudit(db, { workspaceId: base.workspaceId, targetType: 'product', targetId: p.id, page: 1, pageSize: 2 })
    expect(page1.total).toBe(5)
    expect(page1.items.map((e) => e.action)).toEqual(['product.update', 'product.update'])
    expect(page1.items[0]).toMatchObject({ actorType: 'user', actorUserId: user.id, actorName: 'Owner' })
    const page3 = await listAudit(db, { workspaceId: base.workspaceId, targetType: 'product', targetId: p.id, page: 3, pageSize: 2 })
    expect(page3.items.map((e) => e.action)).toEqual(['product.create'])
    // another workspace asking for this product's history sees nothing
    expect((await listAudit(db, { workspaceId: other.base.workspaceId, targetType: 'product', targetId: p.id, page: 1, pageSize: 10 })).total).toBe(0)
    expect((await listAudit(db, { workspaceId: other.base.workspaceId, targetType: 'product', targetId: q.id, page: 1, pageSize: 10 })).total).toBe(1)
  })

  it('redacts credential-looking keys on the way in and out, and turns bigint and dates into JSON', async () => {
    const { base, ws } = await setup()
    const p = await create(base)
    await recordAudit(db, { workspaceId: base.workspaceId, actor: { type: 'user', userId: base.actorUserId }, action: 'test.event', targetType: 'product', targetId: p.id, change: { password: 'hunter2', nested: { apiKey: 'k', big: 5n, when: new Date(0) }, ok: 'fine' } })
    const [row] = await pool.query(`select change from audit_logs where action = 'test.event'`).then((r) => r.rows)
    expect(row.change).toEqual({ password: '[redacted]', nested: { apiKey: '[redacted]', big: '5', when: '1970-01-01T00:00:00.000Z' }, ok: 'fine' })
    expect(redactChange({ Authorization: 'Bearer x', accessToken: 't', list: [{ secret: 1 }] })).toEqual({ Authorization: '[redacted]', accessToken: '[redacted]', list: [{ secret: '[redacted]' }] })
    void ws
  })

  it('is append-only: the audit log refuses updates and deletes', async () => {
    const { base } = await setup()
    const p = await create(base)
    await expect(pool.query(`update audit_logs set action = 'x' where target_id = $1`, [p.id])).rejects.toMatchObject({ code: '23001' })
    await expect(pool.query(`delete from audit_logs where target_id = $1`, [p.id])).rejects.toMatchObject({ code: '23001' })
  })
})

describe('image variants schema', () => {
  const valid = { variant: 'thumb-320', key: 'derivatives/w/p/i/thumb-320.jpg', mime: 'image/jpeg' as const, width: 320, height: 213, bytes: 7801, sha256: 'c'.repeat(64), recipe: 'v1|@jsquash/jpeg@1.6.0|box|q82' }
  it('accepts the documented shape and rejects anything else', () => {
    expect(imageVariantsSchema.safeParse([valid]).success).toBe(true)
    expect(imageVariantsSchema.safeParse([]).success).toBe(true)
    for (const bad of [
      { ...valid, extra: 1 }, { ...valid, width: 0 }, { ...valid, width: 1.5 }, { ...valid, sha256: 'xyz' }, { ...valid, mime: 'image/svg+xml' },
      { ...valid, variant: '../x' }, { ...valid, key: '' }, { ...valid, bytes: -1 }, { ...valid, recipe: undefined },
    ]) expect(imageVariantsSchema.safeParse([bad]).success, JSON.stringify(bad)).toBe(false)
    expect(imageVariantsSchema.safeParse([valid, valid]).success).toBe(false) // duplicate name
    expect(imageVariantsSchema.safeParse({}).success).toBe(false)
  })
  it('treats a stored value that does not match as having no variants (never trusted for a key)', () => {
    expect(parseImageVariants([valid])).toEqual([valid])
    expect(parseImageVariants([{ ...valid, key: 5 }])).toEqual([])
    expect(parseImageVariants('x')).toEqual([])
  })
  it('is what the database column holds: a jsonb array (CHECK product_images_variants_is_array)', async () => {
    const { base, ws } = await setup()
    const p = await create(base)
    const imageId = randomUUID()
    await addProductImage(db, { ...base, productId: p.id, imageId, storageKey: `originals/${ws.id}/${p.id}/${imageId}.jpg`, sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: 5, uploadState: 'uploaded', variants: [valid] })
    const [row] = await listProductImages(db, ws.id, p.id)
    expect(parseImageVariants(row!.variants)).toEqual([valid])
  })
})

describe('nextSku', () => {
  it('is a plain counter row in settings', async () => {
    const { ws } = await setup()
    expect(await db.transaction((tx) => nextSku(tx, ws.id))).toBe('P-1')
    expect((await db.select().from(s.settings).where(and(eq(s.settings.workspaceId, ws.id), eq(s.settings.key, 'product.sku_sequence'))))[0]?.value).toEqual({ last: 1 })
    void sql
  })
})

describe('audit actors, source and redaction keys', () => {
  it('records system and worker actors without a user id, a source in the envelope, and the CHECK still demands a user for a user actor', async () => {
    const { base } = await setup()
    const p = await create(base)
    await recordAudit(db, { workspaceId: base.workspaceId, actor: { type: 'system' }, source: 'ai', action: 'test.sys', targetType: 'product', targetId: p.id, change: { a: 1 } })
    await recordAudit(db, { workspaceId: base.workspaceId, actor: { type: 'worker' }, source: 'worker', action: 'test.wrk', targetType: 'product', targetId: p.id, change: null })
    const rows = (await pool.query(`select action, actor_type, actor_user_id, change from audit_logs where action like 'test.%' order by action`)).rows
    expect(rows).toEqual([
      { action: 'test.sys', actor_type: 'system', actor_user_id: null, change: { a: 1, source: 'ai' } },
      { action: 'test.wrk', actor_type: 'worker', actor_user_id: null, change: { source: 'worker' } },
    ])
    await expect(pool.query(`insert into audit_logs (workspace_id, actor_type, action, target_type) values ($1, 'user', 'x', 'product')`, [base.workspaceId])).rejects.toMatchObject({ code: '23514', constraint: 'audit_logs_user_actor_has_user' })
    const list = await listAudit(db, { workspaceId: base.workspaceId, targetType: 'product', targetId: p.id, page: 1, pageSize: 10 })
    expect(list.items.filter((e) => e.actorType === 'system')[0]).toMatchObject({ actorUserId: null, actorName: null })
  })

  it('masks credentials but not usage counters or ordinary attribute names', () => {
    for (const key of ['password', 'Password', 'secret', 'clientSecret', 'apiKey', 'api_key', 'API-KEY', 'accessToken', 'refresh_token', 'refreshToken', 'authorization', 'Authorization', 'cookie', 'credential', 'credentials', 'privateKey', 'idToken', 'sessionToken']) {
      expect(isSecretKey(key), key).toBe(true)
    }
    for (const key of ['tokensUsed', 'inputTokens', 'outputTokens', 'Passenger count', 'Token', 'token', 'tokens', 'keywords', 'title', 'passenger', 'compass', 'Cookies and cream']) {
      expect(isSecretKey(key), key).toBe(key === 'Cookies and cream')
    }
    expect(redactChange({ tokensUsed: 5, Token: 'AB-12', 'Passenger count': 3, accessToken: 'x', nested: { refreshToken: 'y', inputTokens: 9 } })).toEqual({
      tokensUsed: 5, Token: 'AB-12', 'Passenger count': 3, accessToken: '[redacted]', nested: { refreshToken: '[redacted]', inputTokens: 9 },
    })
  })
})

describe('composition in one transaction (Db | Tx)', () => {
  it('create + add image + audit commit together and roll back as a whole', async () => {
    const { base, ws } = await setup()
    const imageId = randomUUID()
    const compose = (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], fail: boolean) =>
      (async () => {
        const p = await createProduct(tx, { ...base, originalTitle: 'Composed', currency: 'EUR', initialStock: 2 })
        await addProductImage(tx, { ...base, productId: p.id, imageId, storageKey: `originals/${ws.id}/${p.id}/${imageId}.jpg`, sha256: 'd'.repeat(64), mime: 'image/jpeg', bytes: 9, uploadState: 'pending', variants: [] })
        await recordAudit(tx, { workspaceId: ws.id, actor: { type: 'user', userId: base.actorUserId }, action: 'test.composed', targetType: 'product', targetId: p.id, change: {} })
        if (fail) throw new Error('boom')
        return p
      })()
    await expect(db.transaction((tx) => compose(tx, true))).rejects.toThrow('boom')
    for (const table of ['products', 'product_images', 'inventory_movements', 'audit_logs']) {
      expect((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n, table).toBe(0)
    }
    expect((await create(base)).sku).toBe('P-1') // the SKU counter rolled back too
    await resetTables(pool)
    const { base: b2, ws: ws2 } = await setup()
    void b2; void ws2
  })

  it('commits the same composition, and a failing inner call (savepoint) leaves the outer transaction usable', async () => {
    const { base, ws } = await setup()
    const made = await db.transaction(async (tx) => {
      const p = await createProduct(tx, { ...base, originalTitle: 'Kept', currency: 'EUR' })
      await expect(updateProduct(tx, { ...base, id: randomUUID(), expectedVersion: 1, patch: { title: 'x' } })).rejects.toMatchObject({ code: 'not_found' })
      await updateProduct(tx, { ...base, id: p.id, expectedVersion: 1, patch: { title: 'Titled' } })
      return p
    })
    expect(await getProduct(db, ws.id, made.id)).toMatchObject({ title: 'Titled', version: 2 })
    expect((await auditOf(made.id)).map((e) => e.action)).toEqual(['product.create', 'product.update'])
  })
})

describe('setImageDerivatives (derivatives are not content)', () => {
  const variant = { variant: 'thumb-320', key: 'derivatives/w/p/i/thumb-320.jpg', mime: 'image/jpeg' as const, width: 320, height: 213, bytes: 100, sha256: 'e'.repeat(64), recipe: 'v1|x' }
  const pending = async (base: { workspaceId: string; actorUserId: string }, productId: string) => {
    const imageId = randomUUID()
    return (await addProductImage(db, { ...base, productId, imageId, storageKey: `originals/${base.workspaceId}/${productId}/${imageId}.jpg`, sha256: 'f'.repeat(64), mime: 'image/jpeg', bytes: 9, uploadState: 'pending', variants: [] })).image
  }

  it('moves pending to uploaded with variants, or to failed, without bumping the version or writing an audit event', async () => {
    const { base, ws } = await setup()
    const p = await create(base)
    const image = await pending(base, p.id)
    expect(image).toMatchObject({ uploadState: 'pending', variants: [] })
    const versionBefore = (await getProduct(db, ws.id, p.id))!.version
    const auditBefore = (await auditOf(p.id)).length
    expect(await setImageDerivatives(db, { workspaceId: ws.id, imageId: image.id, variants: [variant], uploadState: 'uploaded' })).toMatchObject({ uploadState: 'uploaded', variants: [variant] })
    expect(await setImageDerivatives(db, { workspaceId: ws.id, imageId: image.id, variants: [], uploadState: 'failed' })).toMatchObject({ uploadState: 'failed', variants: [] })
    expect((await getProduct(db, ws.id, p.id))!.version).toBe(versionBefore)
    expect(await auditOf(p.id)).toHaveLength(auditBefore)
  })

  it('refuses another workspace, an invalid variants value, and keeps the storage key immutable', async () => {
    const a = await setup()
    const b = await setup()
    const p = await create(a.base)
    const image = await pending(a.base, p.id)
    expect(await setImageDerivatives(db, { workspaceId: b.ws.id, imageId: image.id, variants: [variant], uploadState: 'uploaded' })).toBeNull()
    expect((await listProductImages(db, a.ws.id, p.id))[0]).toMatchObject({ uploadState: 'pending', variants: [] })
    await expect(setImageDerivatives(db, { workspaceId: a.ws.id, imageId: image.id, variants: [{ ...variant, sha256: 'bad' }], uploadState: 'uploaded' })).rejects.toBeDefined()
    await expect(pool.query(`update product_images set storage_key = 'originals/x/y.jpg' where id = $1`, [image.id])).rejects.toMatchObject({ code: '23001' })
  })
})
