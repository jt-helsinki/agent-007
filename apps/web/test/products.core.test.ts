import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb } from '@marketplace/db'
import { createProductCore, getFacetsCore, getProductCore, listProductAuditCore, listProductsCore, updateProductCore, type Ctx } from '../src/server/products.core'
import { auditListInput, createProductInput, listProductsInput, updateProductInput } from '../src/server/product-schemas'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const create = (input: Parameters<typeof createProductInput.parse>[0], c: Ctx = ctx) => createProductCore(db, c, createProductInput.parse({ currency: 'EUR', ...(input as object) }))
const update = (input: unknown, c: Ctx = ctx) => updateProductCore(db, c, updateProductInput.parse(input))

describe('input schemas (untrusted input)', () => {
  it('accepts exact money strings and refuses numbers, negatives, unknown currencies, extra keys and a client workspace id', () => {
    const ok = createProductInput.parse({ originalTitle: ' Lamp ', defaultPrice: { minor: '1999', currency: 'EUR' } })
    expect(ok.originalTitle).toBe('Lamp')
    expect(ok.defaultPrice).toEqual({ minor: 1999n, currency: 'EUR' })
    const bad = (extra: object) => createProductInput.safeParse({ originalTitle: 'x', ...extra }).success
    expect(bad({ defaultPrice: { minor: 1999, currency: 'EUR' } })).toBe(false) // a JSON number
    expect(bad({ defaultPrice: { minor: '19.99', currency: 'EUR' } })).toBe(false)
    expect(bad({ defaultPrice: { minor: '-5', currency: 'EUR' } })).toBe(false)
    expect(bad({ defaultPrice: { minor: '9223372036854775808', currency: 'EUR' } })).toBe(false) // beyond int64
    expect(bad({ defaultPrice: { minor: '5', currency: 'XXX' } })).toBe(false)
    expect(bad({ defaultPrice: { minor: '5', currency: 'EUR', extra: 1 } })).toBe(false)
    expect(bad({ workspaceId: randomUUID() })).toBe(false)
    expect(bad({ status: 'LISTED' })).toBe(false) // status is not client-settable
    expect(bad({ onHand: 5 })).toBe(false) // stock only via initialStock / the ledger
    expect(bad({ initialStock: -1 })).toBe(false)
    expect(bad({ initialStock: 1.5 })).toBe(false)
    expect(bad({ sku: '../etc' })).toBe(false)
    expect(bad({ originalTitle: '   ' })).toBe(false)
    expect(bad({ attributes: { weight: 1.5 } })).toBe(false) // floats are not canonical-JSON compatible
    expect(bad({ attributes: { color: 'red', size: 3, nested: { a: [1, 2] } } })).toBe(true)
    expect(bad({ keywords: Array.from({ length: 51 }, (_, i) => `k${i}`) })).toBe(false)
  })

  it('refuses an empty patch, unknown patch fields, a stale-less update and non-uuid ids', () => {
    const id = randomUUID()
    expect(updateProductInput.safeParse({ id, expectedVersion: 1, patch: {} }).success).toBe(false)
    expect(updateProductInput.safeParse({ id, expectedVersion: 1, patch: { status: 'SOLD' } }).success).toBe(false)
    expect(updateProductInput.safeParse({ id, expectedVersion: 1, patch: { onHand: 3 } }).success).toBe(false)
    expect(updateProductInput.safeParse({ id, patch: { title: 'x' } }).success).toBe(false)
    expect(updateProductInput.safeParse({ id: 'nope', expectedVersion: 1, patch: { title: 'x' } }).success).toBe(false)
    expect(updateProductInput.safeParse({ id, expectedVersion: 0, patch: { title: 'x' } }).success).toBe(false)
    expect(updateProductInput.safeParse({ id, expectedVersion: 1, patch: { title: 'x' }, workspaceId: id }).success).toBe(false)
    expect(updateProductInput.safeParse({ id, expectedVersion: 1, patch: { title: '' } }).success).toBe(true) // blank clears the title
    expect(listProductsInput.safeParse({ pageSize: 101 }).success).toBe(false)
    expect(listProductsInput.safeParse({ page: 0 }).success).toBe(false)
    expect(listProductsInput.safeParse({ sort: 'password' }).success).toBe(false)
    expect(listProductsInput.safeParse({ statuses: ['GONE'] }).success).toBe(false)
    expect(auditListInput.safeParse({ productId: 'x' }).success).toBe(false)
  })
})

describe('product cores', () => {
  it('creates an UNLISTED draft whose DTO is JSON-safe (money as strings, ISO dates) and whose stock came through the ledger', async () => {
    const { product, images } = await create({ originalTitle: 'Brass lamp', defaultPrice: { minor: '12345', currency: 'EUR' }, cost: { minor: '500', currency: 'EUR' }, initialStock: 4, keywords: ['brass', 'brass', 'lamp'] })
    expect(images).toEqual([])
    expect(product).toMatchObject({
      sku: 'P-1', status: 'UNLISTED', reviewStatus: 'draft', version: 1, onHand: 4, reserved: 0, available: 4, keywords: ['brass', 'lamp'],
      defaultPrice: { minor: '12345', currency: 'EUR' }, cost: { minor: '500', currency: 'EUR' }, currency: 'EUR', title: null,
    })
    expect(() => JSON.stringify(product)).not.toThrow() // no bigint anywhere
    expect(product.createdAt).toMatch(/^\d{4}-\d\d-\d\dT/)
    const movements = (await db.execute(sql`select reason, on_hand_delta from inventory_movements`)).rows
    expect(movements).toEqual([{ reason: 'initial_stock', on_hand_delta: 4 }])
  })

  it('uses the workspace default currency when none is given, and says currency_required when there is none', async () => {
    await expect(createProductCore(db, ctx, createProductInput.parse({ originalTitle: 'x' }))).rejects.toMatchObject({ code: 'currency_required' })
    await db.execute(sql`update workspaces set default_currency = 'SEK'`)
    const withDefault: Ctx = { ...ctx, workspace: { ...ctx.workspace, defaultCurrency: 'SEK' } }
    expect((await createProductCore(db, withDefault, createProductInput.parse({ originalTitle: 'x' }))).product.currency).toBe('SEK')
  })

  it('updates with the expected version, reports the edit impact, and returns the latest on a conflict (nothing written)', async () => {
    const { product } = await create({ originalTitle: 'Lamp', title: 'Old' })
    const ok = await update({ id: product.id, expectedVersion: 1, patch: { title: 'New', description: 'Nice' } })
    expect(ok).toMatchObject({ ok: true, unchanged: false, changedFields: ['title', 'description'], editImpact: { kind: 'material', invalidatesApproval: true }, product: { title: 'New', version: 2 } })
    const nonMaterial = await update({ id: product.id, expectedVersion: 2, patch: { location: 'A1' } })
    expect(nonMaterial).toMatchObject({ ok: true, editImpact: { kind: 'non_material', invalidatesApproval: false }, product: { version: 3 } })
    const stale = await update({ id: product.id, expectedVersion: 1, patch: { title: 'Mine' } })
    expect(stale).toMatchObject({ ok: false, code: 'version_conflict', latest: { title: 'New', version: 3 } })
    expect((await getProductCore(db, ctx, product.id)).product.title).toBe('New')
    const same = await update({ id: product.id, expectedVersion: 3, patch: { title: 'New' } })
    expect(same).toMatchObject({ ok: true, unchanged: true, product: { version: 3 } })
  })

  it('lists with search, filters and a total, and serves the audit history (who, what, when, before and after)', async () => {
    const { product } = await create({ originalTitle: 'Brass lamp', category: 'Home', condition: 'used' })
    await create({ originalTitle: 'Wool scarf', category: 'Clothing', condition: 'new' })
    await update({ id: product.id, expectedVersion: 1, patch: { title: 'Brass desk lamp' } })
    const page = await listProductsCore(db, ctx, listProductsInput.parse({ search: 'lamp', pageSize: 10 }))
    expect(page).toMatchObject({ total: 1, page: 1, pageSize: 10, pageCount: 1 })
    expect(page.items[0]).toMatchObject({ id: product.id, title: 'Brass desk lamp', available: 0 })
    expect('description' in page.items[0]!).toBe(false)
    expect(await getFacetsCore(db, ctx)).toEqual({ categories: ['Clothing', 'Home'], conditions: ['new', 'used'] })
    const audit = await listProductAuditCore(db, ctx, auditListInput.parse({ productId: product.id }))
    expect(audit).toMatchObject({ total: 2, page: 1, pageCount: 1 })
    expect(audit.items[0]).toMatchObject({ action: 'product.update', actor: { type: 'user', userId: ctx.userId, name: 'Owner' } })
    expect(audit.items[0]!.change).toMatchObject({ fields: { title: { from: null, to: 'Brass desk lamp' } }, versionFrom: 1, versionTo: 2 })
    expect(audit.items[1]!.action).toBe('product.create')
    expect(JSON.stringify(audit)).not.toMatch(/password|secret|token/i)
  })

  it('cannot read, edit or audit another workspace\'s product', async () => {
    const { product } = await create({ originalTitle: 'Mine' })
    const other: Ctx = { userId: ctx.userId, workspace: await secondWorkspace() }
    await expect(getProductCore(db, other, product.id)).rejects.toMatchObject({ code: 'not_found' })
    await expect(update({ id: product.id, expectedVersion: 1, patch: { title: 'stolen' } }, other)).rejects.toMatchObject({ code: 'not_found' })
    await expect(listProductAuditCore(db, other, auditListInput.parse({ productId: product.id }))).rejects.toMatchObject({ code: 'not_found' })
    expect((await listProductsCore(db, other, listProductsInput.parse({}))).total).toBe(0)
    expect((await getProductCore(db, ctx, product.id)).product).toMatchObject({ title: null, version: 1 })
    await create({ originalTitle: 'Theirs' }, other)
    expect((await listProductsCore(db, ctx, listProductsInput.parse({}))).items.map((i) => i.originalTitle)).toEqual(['Mine'])
  })

  it('answers not_found for an unknown product id', async () => {
    await expect(getProductCore(db, ctx, randomUUID())).rejects.toMatchObject({ code: 'not_found' })
  })
})
