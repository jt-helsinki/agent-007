// Mutation-testing additions (task C10): every patch field, the conflict and unchanged paths, SKU rules, and the sort and search rules of the product list.
import { randomUUID } from 'node:crypto'
import { money } from '@marketplace/domain'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createProduct, escapeLike, getProduct, listProductFacets, listProducts, nextSku, PRODUCT_MAX_PAGE_SIZE, ProductError, type ProductSort, SEARCH_MAX_TOKENS, updateProduct, type ProductPatch } from '../src/index.ts'
import { allowSeveralWorkspaces, newUser, newWorkspace, openDb, resetTables, restoreSingleWorkspace } from './helpers.ts'

const { db, pool, close } = openDb()
beforeAll(() => allowSeveralWorkspaces(pool))
afterAll(async () => {
  await resetTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(() => resetTables(pool))

async function setup() {
  const ws = await newWorkspace(db)
  const user = await newUser(db)
  return { ws, user, base: { workspaceId: ws.id, actorUserId: user.id } }
}
type Base = { workspaceId: string; actorUserId: string }
const create = (base: Base, over: Partial<Parameters<typeof createProduct>[1]> = {}) => createProduct(db, { ...base, originalTitle: 'Brass candle holder', currency: 'EUR', ...over } as never)
const audit = async (id: string, action: string) => (await pool.query('select change, actor_user_id, correlation_id from audit_logs where target_id = $1 and action = $2 order by occurred_at', [id, action])).rows

describe('createProduct', () => {
  it('stores every given field, defaults the others, and audits the creation envelope', async () => {
    const { base, user } = await setup()
    const p = await create(base, {
      originalTitle: 'Original', title: 'Title', description: 'Desc', keywords: ['a', 'b'], category: 'Home', condition: 'Used', attributes: { colour: 'gold' },
      cost: money(250n, 'EUR'), defaultPrice: money(1999n, 'EUR'), location: 'Shelf 3', initialStock: 4, source: 'ui', correlationId: 'cr',
    })
    expect(p).toMatchObject({
      originalTitle: 'Original', title: 'Title', description: 'Desc', keywords: ['a', 'b'], category: 'Home', condition: 'Used', attributes: { colour: 'gold' },
      costMinor: 250n, defaultPriceMinor: 1999n, currency: 'EUR', location: 'Shelf 3', status: 'UNLISTED', reviewStatus: 'draft', onHand: 4, version: 1,
    })
    const [event] = await audit(p.id, 'product.create')
    expect(event).toMatchObject({ actor_user_id: user.id, correlation_id: 'cr' })
    expect(event.change).toEqual({
      sku: 'P-1', originalTitle: 'Original', title: 'Title', description: 'Desc', keywords: ['a', 'b'], category: 'Home', condition: 'Used', attributes: { colour: 'gold' },
      cost: { minor: '250', currency: 'EUR' }, defaultPrice: { minor: '1999', currency: 'EUR' }, currency: 'EUR', location: 'Shelf 3', initialStock: 4, status: 'UNLISTED', source: 'ui',
    })
    expect((await pool.query('select reason, on_hand_delta from inventory_movements where product_id = $1', [p.id])).rows).toEqual([{ reason: 'initial_stock', on_hand_delta: 4 }])
  })
  it('nulls the optional fields, with no stock movement for zero stock', async () => {
    const { base } = await setup()
    const p = await create(base)
    expect(p).toMatchObject({ title: null, description: null, keywords: [], category: null, condition: null, attributes: {}, costMinor: null, defaultPriceMinor: null, location: null, onHand: 0 })
    const [event] = await audit(p.id, 'product.create')
    expect(event.change).toMatchObject({ cost: null, defaultPrice: null, initialStock: 0 })
    expect((await pool.query('select count(*)::int as n from inventory_movements')).rows[0].n).toBe(0)
  })
  it('refuses a duplicate typed SKU, accepts a fresh one, and records a worker actor', async () => {
    const { base } = await setup()
    await create(base, { sku: 'MY-1' })
    await expect(create(base, { sku: 'MY-1' })).rejects.toThrow(expect.objectContaining({ code: 'sku_taken' }))
    const p = await create(base, { sku: 'MY-2' })
    expect(p.sku).toBe('MY-2')
    const w = await createProduct(db, { workspaceId: base.workspaceId, actor: { type: 'worker' }, originalTitle: 'x', currency: 'EUR' })
    expect((await pool.query('select actor_type, actor_user_id from audit_logs where target_id = $1', [w.id])).rows).toEqual([{ actor_type: 'worker', actor_user_id: null }])
  })
  it('needs a currency and refuses amounts in another one', async () => {
    const { base } = await setup()
    await expect(createProduct(db, { ...base, originalTitle: 'x' })).rejects.toThrow(expect.objectContaining({ code: 'currency_required' }))
    expect((await createProduct(db, { ...base, originalTitle: 'x', workspaceDefaultCurrency: 'USD' })).currency).toBe('USD')
    expect((await createProduct(db, { ...base, originalTitle: 'x', defaultPrice: money(5n, 'GBP') })).currency).toBe('GBP')
    expect((await createProduct(db, { ...base, originalTitle: 'x', cost: money(5n, 'JPY'), workspaceDefaultCurrency: 'USD' })).currency).toBe('JPY')
    await expect(create(base, { cost: money(5n, 'USD') })).rejects.toThrow(expect.objectContaining({ code: 'currency_mismatch' }))
    await expect(create(base, { defaultPrice: money(5n, 'USD') })).rejects.toThrow(expect.objectContaining({ code: 'currency_mismatch' }))
  })
  it('rolls back the SKU counter, product and stock when the create fails', async () => {
    const { base } = await setup()
    await expect(create(base, { cost: money(5n, 'USD') })).rejects.toThrow()
    expect((await create(base)).sku).toBe('P-1')
  })
})

describe('nextSku', () => {
  it('counts per workspace, skips taken numbers and starts at 1', async () => {
    const { base, ws } = await setup()
    await create(base, { sku: 'P-1' })
    await create(base, { sku: 'P-3' })
    expect(await nextSku(db, ws.id)).toBe('P-2')
    expect(await nextSku(db, ws.id)).toBe('P-4')
    const other = await newWorkspace(db)
    expect(await nextSku(db, other.id)).toBe('P-1')
    expect(ProductError.name).toBe('ProductError')
    expect(new ProductError('not_found')).toMatchObject({ name: 'ProductError', code: 'not_found', message: 'not_found' })
  })
})

describe('updateProduct', () => {
  const update = (base: Base, id: string, expectedVersion: number, patch: ProductPatch, extra: Record<string, unknown> = {}) => updateProduct(db, { ...base, id, expectedVersion, patch, ...extra })
  const fresh = async () => {
    const { base, ws } = await setup()
    const p = await create(base, { title: 'T', description: 'D', keywords: ['k'], category: 'C', condition: 'N', attributes: { a: 1 }, location: 'L', cost: money(100n, 'EUR'), defaultPrice: money(500n, 'EUR') })
    return { base, ws, p }
  }

  it.each<[string, ProductPatch, Record<string, unknown>, 'material' | 'non_material']>([
    ['originalTitle', { originalTitle: 'New original' }, { originalTitle: 'New original' }, 'non_material'],
    ['title', { title: 'New' }, { title: 'New' }, 'material'],
    ['title to null', { title: null }, { title: null }, 'material'],
    ['description', { description: 'Other' }, { description: 'Other' }, 'material'],
    ['description to null', { description: null }, { description: null }, 'material'],
    ['keywords', { keywords: ['x', 'y'] }, { keywords: ['x', 'y'] }, 'material'],
    ['category', { category: 'Other' }, { category: 'Other' }, 'material'],
    ['category to null', { category: null }, { category: null }, 'material'],
    ['condition', { condition: 'Used' }, { condition: 'Used' }, 'material'],
    ['attributes', { attributes: { b: 2 } }, { attributes: { b: 2 } }, 'material'],
    ['location', { location: 'Shelf' }, { location: 'Shelf' }, 'non_material'],
    ['location to null', { location: null }, { location: null }, 'non_material'],
    ['cost', { cost: money(300n, 'EUR') }, { costMinor: 300n, defaultPriceMinor: 500n }, 'non_material'],
    ['cost to null', { cost: null }, { costMinor: null, defaultPriceMinor: 500n }, 'non_material'],
    ['defaultPrice', { defaultPrice: money(900n, 'EUR') }, { defaultPriceMinor: 900n, costMinor: 100n }, 'material'],
    ['defaultPrice to null', { defaultPrice: null }, { defaultPriceMinor: null, costMinor: 100n }, 'material'],
    ['currency with both amounts', { currency: 'USD', cost: money(100n, 'USD'), defaultPrice: money(500n, 'USD') }, { currency: 'USD', costMinor: 100n, defaultPriceMinor: 500n }, 'material'],
  ])('changes %s, bumps the version once and audits the before and after', async (_name, patch, expected, kind) => {
    const { base, p } = await fresh()
    const r = await update(base, p.id, 1, patch, { source: 'ui', correlationId: 'k1' })
    expect(r.kind).toBe('updated')
    if (r.kind !== 'updated') return
    expect(r.product).toMatchObject({ ...expected, version: 2 })
    expect(r.classification.kind).toBe(kind)
    const stored = await getProduct(db, base.workspaceId, p.id)
    expect(stored).toMatchObject(expected)
    // every field that was not in the patch is unchanged
    const untouched = ['originalTitle', 'title', 'description', 'category', 'condition', 'location'].filter((f) => !(f in expected) && !(f in patch))
    for (const f of untouched) expect((stored as Record<string, unknown>)[f]).toEqual((p as Record<string, unknown>)[f])
    expect(stored!.keywords).toEqual('keywords' in expected ? expected.keywords : p.keywords)
    expect(stored!.attributes).toEqual('attributes' in expected ? expected.attributes : p.attributes)
    const [event] = await audit(p.id, 'product.update')
    expect(event.correlation_id).toBe('k1')
    expect(event.change).toMatchObject({ versionFrom: 1, versionTo: 2, editKind: kind, invalidatesApproval: kind === 'material', source: 'ui' })
    expect(Object.keys(event.change.fields).sort()).toEqual([...r.changedFields].sort())
  })

  it('records each changed field as from and to', async () => {
    const { base, p } = await fresh()
    const r = await update(base, p.id, 1, { title: 'N', cost: money(300n, 'EUR'), keywords: ['z'] })
    if (r.kind !== 'updated') throw new Error('expected an update')
    expect(r.changedFields).toEqual(['title', 'keywords', 'cost'])
    const [event] = await audit(p.id, 'product.update')
    expect(event.change.fields).toEqual({
      title: { from: 'T', to: 'N' }, keywords: { from: ['k'], to: ['z'] }, cost: { from: { minor: '100', currency: 'EUR' }, to: { minor: '300', currency: 'EUR' } },
    })
  })

  it('a patch that changes nothing (also a re-ordered attributes object) writes nothing', async () => {
    const { base, p } = await fresh()
    const r = await update(base, p.id, 1, { title: 'T', attributes: { a: 1 }, cost: money(100n, 'EUR'), keywords: ['k'] })
    expect(r.kind).toBe('unchanged')
    const attrs = await update(base, (await create(base, { attributes: { x: 1, y: { p: 1, q: 2 } } })).id, 1, { attributes: { y: { q: 2, p: 1 }, x: 1 } })
    expect(attrs.kind).toBe('unchanged')
    expect((await getProduct(db, base.workspaceId, p.id))!.version).toBe(1)
    expect(await audit(p.id, 'product.update')).toEqual([])
  })

  it('returns the latest row on a stale version and changes nothing', async () => {
    const { base, p } = await fresh()
    await update(base, p.id, 1, { title: 'First' })
    const r = await update(base, p.id, 1, { title: 'Second' })
    expect(r.kind).toBe('conflict')
    if (r.kind === 'conflict') expect(r.latest).toMatchObject({ title: 'First', version: 2 })
    expect((await getProduct(db, base.workspaceId, p.id))!.title).toBe('First')
    expect(await audit(p.id, 'product.update')).toHaveLength(1)
  })

  it('refuses an unknown product and another workspace\'s product', async () => {
    const { base, p } = await fresh()
    const other = await newWorkspace(db)
    await expect(update(base, randomUUID(), 1, { title: 'x' })).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
    await expect(update({ ...base, workspaceId: other.id }, p.id, 1, { title: 'x' })).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
  })

  it('changes the currency only when every amount is given in it', async () => {
    const { base, p } = await fresh()
    await expect(update(base, p.id, 1, { currency: 'USD' })).rejects.toThrow(expect.objectContaining({ code: 'currency_mismatch' }))
    await expect(update(base, p.id, 1, { cost: money(1n, 'USD') })).rejects.toThrow(expect.objectContaining({ code: 'currency_mismatch' }))
    await expect(update(base, p.id, 1, { defaultPrice: money(1n, 'USD') })).rejects.toThrow(expect.objectContaining({ code: 'currency_mismatch' }))
    expect((await getProduct(db, base.workspaceId, p.id))!.currency).toBe('EUR')
    const bare = await create(base)
    const r = await update(base, bare.id, 1, { currency: 'USD' })
    expect(r.kind).toBe('updated')
    expect((await getProduct(db, base.workspaceId, bare.id))!.currency).toBe('USD')
  })
})

describe('listProducts', () => {
  const seed = async () => {
    const { base, ws } = await setup()
    const mk = (title: string, over: Record<string, unknown> = {}) => create(base, { title, originalTitle: `orig ${title}`, ...over })
    const a = await mk('Alpha lamp', { category: 'Home', condition: 'New', defaultPrice: money(300n, 'EUR'), keywords: ['brass'], initialStock: 5 })
    const b = await mk('bravo vase', { category: 'Home', condition: 'Used', defaultPrice: money(100n, 'EUR'), initialStock: 1 })
    const c = await mk('Charlie 50%_off', { category: 'Toys', condition: 'New', initialStock: 3 })
    return { base, ws, a, b, c }
  }
  const titles = (r: { items: { title: string | null }[] }) => r.items.map((i) => i.title)

  it('sorts by every key in both directions, with a stable id tie-break', async () => {
    const { ws } = await seed()
    const by = async (sort: ProductSort, direction: 'asc' | 'desc') => titles(await listProducts(db, ws.id, { sort, direction }))
    expect(await by('title', 'asc')).toEqual(['Alpha lamp', 'bravo vase', 'Charlie 50%_off'])
    expect(await by('title', 'desc')).toEqual(['Charlie 50%_off', 'bravo vase', 'Alpha lamp'])
    expect(await by('sku', 'asc')).toEqual(['Alpha lamp', 'bravo vase', 'Charlie 50%_off'])
    expect(await by('sku', 'desc')).toEqual(['Charlie 50%_off', 'bravo vase', 'Alpha lamp'])
    expect(await by('created', 'asc')).toEqual(['Alpha lamp', 'bravo vase', 'Charlie 50%_off'])
    expect(await by('created', 'desc')).toEqual(['Charlie 50%_off', 'bravo vase', 'Alpha lamp'])
    expect(await by('price', 'asc')).toEqual(['bravo vase', 'Alpha lamp', 'Charlie 50%_off']) // no price sorts last
    expect(await by('price', 'desc')).toEqual(['Alpha lamp', 'bravo vase', 'Charlie 50%_off'])
    expect(await by('stock', 'asc')).toEqual(['bravo vase', 'Charlie 50%_off', 'Alpha lamp'])
    expect(await by('stock', 'desc')).toEqual(['Alpha lamp', 'Charlie 50%_off', 'bravo vase'])
    await pool.query(`update products set updated_at = now() + interval '1 hour' where title = 'bravo vase'`)
    expect(await by('updated', 'desc')).toEqual(['bravo vase', 'Charlie 50%_off', 'Alpha lamp'])
    expect(await by('updated', 'asc')).toEqual(['Alpha lamp', 'Charlie 50%_off', 'bravo vase'])
    expect(titles(await listProducts(db, ws.id, {}))).toEqual(['Charlie 50%_off', 'bravo vase', 'Alpha lamp']) // default: newest created first
  })
  it('orders SKUs naturally (P-2 before P-10)', async () => {
    const { base, ws } = await setup()
    for (let i = 0; i < 10; i++) await create(base, { originalTitle: `n${i}` })
    const r = await listProducts(db, ws.id, { sort: 'sku', direction: 'asc', pageSize: 100 })
    expect(r.items.map((i) => i.sku)).toEqual(Array.from({ length: 10 }, (_, i) => `P-${i + 1}`))
  })
  it('searches words as case-insensitive substrings of SKU, titles and keywords, all words required, LIKE characters literal', async () => {
    const { ws } = await seed()
    const search = async (q: string) => titles(await listProducts(db, ws.id, { search: q, sort: 'title', direction: 'asc' }))
    expect(await search('LAMP')).toEqual(['Alpha lamp'])
    expect(await search('orig bravo')).toEqual(['bravo vase'])
    expect(await search('brass')).toEqual(['Alpha lamp'])
    expect(await search('p-2')).toEqual(['bravo vase'])
    expect(await search('  home  ')).toEqual([]) // category is not searched
    expect(await search('50%_off')).toEqual(['Charlie 50%_off'])
    expect(await search('5%')).toEqual([])
    expect(await search('%')).toEqual(['Charlie 50%_off'])
    expect(await search('_')).toEqual(['Charlie 50%_off'])
    expect(await search('a\\')).toEqual([])
    expect(await search('alpha\tlamp')).toEqual(['Alpha lamp'])
    expect(await search('alpha bravo')).toEqual([])
    expect(await search('')).toHaveLength(3)
    expect(await search('   ')).toHaveLength(3)
    expect(escapeLike('a%b_c\\d')).toBe('a\\%b\\_c\\\\d')
  })
  it('uses at most 8 words and at most 100 characters of a word', async () => {
    const { ws, base } = await seed()
    expect(SEARCH_MAX_TOKENS).toBe(8)
    const eight = 'a a a a a a a a'
    expect((await listProducts(db, ws.id, { search: `${eight} zzzz` })).total).toBe(3) // the ninth word is ignored
    expect((await listProducts(db, ws.id, { search: `${eight.replace(/a/g, 'x')}` })).total).toBe(0)
    await create(base, { title: 'z'.repeat(100) })
    expect((await listProducts(db, ws.id, { search: `${'z'.repeat(100)}${'Q'.repeat(50)}` })).total).toBe(1) // only the first 100 characters count
  })
  it('filters by status, category, condition, review status and archive state', async () => {
    const { ws, a, b } = await seed()
    await pool.query(`update products set archived_at = now() where id = $1`, [b.id])
    await pool.query(`update products set review_status = 'approved' where id = $1`, [a.id])
    const n = async (q: object) => (await listProducts(db, ws.id, q)).total
    expect(await n({})).toBe(2)
    expect(await n({ archived: 'include' })).toBe(3)
    expect(await n({ archived: 'only' })).toBe(1)
    expect(await n({ archived: 'exclude' })).toBe(2)
    expect(await n({ statuses: ['UNLISTED'] })).toBe(2)
    expect(await n({ statuses: ['LISTED', 'SOLD'] })).toBe(0)
    expect(await n({ categories: ['Home'] })).toBe(1)
    expect(await n({ categories: ['Home', 'Toys'] })).toBe(2)
    expect(await n({ conditions: ['New'] })).toBe(2)
    expect(await n({ conditions: ['Used'] })).toBe(0)
    expect(await n({ conditions: ['Used'], archived: 'include' })).toBe(1)
    expect(await n({ reviewStatuses: ['approved'] })).toBe(1)
    expect(await n({ reviewStatuses: ['draft'] })).toBe(1)
    expect(await n({ statuses: [], categories: [], conditions: [], reviewStatuses: [] })).toBe(2)
  })
  it('pages, clamps the page size and page, and reports the counts and primary image', async () => {
    const { base, ws } = await setup()
    for (let i = 0; i < 5; i++) await create(base, { originalTitle: `p${i}` })
    const page = async (p: number, s: number) => listProducts(db, ws.id, { page: p, pageSize: s, sort: 'sku', direction: 'asc' })
    const one = await page(1, 2)
    expect([one.page, one.pageSize, one.total, one.items.map((i) => i.sku)]).toEqual([1, 2, 5, ['P-1', 'P-2']])
    expect((await page(3, 2)).items.map((i) => i.sku)).toEqual(['P-5'])
    expect((await page(4, 2)).items).toEqual([])
    expect((await page(0, 2)).page).toBe(1)
    expect((await page(-2, 2)).items.map((i) => i.sku)).toEqual(['P-1', 'P-2'])
    expect((await page(1.9, 2.9)).items).toHaveLength(2)
    expect((await page(1, 0)).pageSize).toBe(1)
    expect((await page(1, -5)).pageSize).toBe(1)
    expect((await page(1, 5000)).pageSize).toBe(PRODUCT_MAX_PAGE_SIZE)
    expect((await listProducts(db, ws.id)).pageSize).toBe(25)
    expect((await listProducts(db, ws.id)).items[0]).toMatchObject({ primaryImageId: null, imageCount: 0 })
  })
  it('lists the distinct categories and conditions of one workspace, sorted', async () => {
    const { ws, base } = await seed()
    await create(base, { category: 'Art', condition: 'Fair' })
    const other = await newWorkspace(db)
    await createProduct(db, { workspaceId: other.id, actorUserId: base.actorUserId, originalTitle: 'x', currency: 'EUR', category: 'Foreign', condition: 'Foreign' })
    expect(await listProductFacets(db, ws.id)).toEqual({ categories: ['Art', 'Home', 'Toys'], conditions: ['Fair', 'New', 'Used'] })
  })
})
