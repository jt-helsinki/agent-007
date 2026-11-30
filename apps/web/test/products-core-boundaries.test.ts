// Mutation-testing additions (task C10): the exact results and audit envelopes of the product cores.
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb } from '@marketplace/db'
import { createProductCore, listProductAuditCore, updateProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput, updateProductInput } from '../src/server/product-schemas'
import { openTestDb } from './test-db'
import { resetAll, restoreSingleWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)
const create = (input: object, correlationId?: string) => createProductCore(db, ctx, createProductInput.parse({ currency: 'EUR', ...input }), correlationId)
const update = (input: unknown, correlationId?: string) => updateProductCore(db, ctx, updateProductInput.parse(input), correlationId)
const events = async (action: string) => {
  const { pool, close } = openTestDb()
  try {
    return (await pool.query('select change, correlation_id from audit_logs where action = $1 order by occurred_at', [action])).rows
  } finally {
    await close()
  }
}

describe('create and update envelopes', () => {
  it('stamps ui as the source and the given correlation id on the audit events', async () => {
    const created = await create({ originalTitle: 'Lamp' }, 'corr-create')
    expect((await events('product.create'))[0]).toMatchObject({ correlation_id: 'corr-create' })
    expect((await events('product.create'))[0].change.source).toBe('ui')
    await update({ id: created.product.id, expectedVersion: created.product.version, patch: { title: 'New' } }, 'corr-update')
    expect((await events('product.update'))[0]).toMatchObject({ correlation_id: 'corr-update' })
    expect((await events('product.update'))[0].change.source).toBe('ui')
  })
  it('generates a correlation id when none is given', async () => {
    await create({ originalTitle: 'Lamp' })
    expect((await events('product.create'))[0].correlation_id).toMatch(/^[0-9a-f-]{36}$/)
  })
  it('an update that changes nothing says so, with no changed fields and no approval impact', async () => {
    const created = await create({ originalTitle: 'Lamp', title: 'Same' })
    const r = await update({ id: created.product.id, expectedVersion: created.product.version, patch: { title: 'Same' } })
    expect(r).toEqual({ ok: true, unchanged: true, product: created.product, changedFields: [], editImpact: { kind: 'none', invalidatesApproval: false } })
  })
  it('a real update reports the changed fields and the edit impact', async () => {
    const created = await create({ originalTitle: 'Lamp', title: 'Old', location: 'A' })
    const material = await update({ id: created.product.id, expectedVersion: 1, patch: { title: 'New' } })
    expect(material).toMatchObject({ ok: true, unchanged: false, changedFields: ['title'], editImpact: { kind: 'material', invalidatesApproval: true } })
    const minor = await update({ id: created.product.id, expectedVersion: 2, patch: { location: 'B' } })
    expect(minor).toMatchObject({ ok: true, unchanged: false, changedFields: ['location'], editImpact: { kind: 'non_material', invalidatesApproval: false } })
    const stale = await update({ id: created.product.id, expectedVersion: 1, patch: { title: 'X' } })
    expect(stale).toMatchObject({ ok: false, code: 'version_conflict', latest: { version: 3, location: 'B' } })
  })
  it('takes the currency of the workspace when the product has none of its own', async () => {
    const r = await createProductCore(db, { ...ctx, workspace: { ...ctx.workspace, defaultCurrency: 'GBP' } }, createProductInput.parse({ originalTitle: 'Lamp' }))
    expect(r.product.currency).toBe('GBP')
  })
})

describe('audit paging', () => {
  it('defaults to page 1 of 25, caps the page size at 100 and counts the pages', async () => {
    const created = await create({ originalTitle: 'Lamp' })
    for (let i = 0; i < 4; i++) await update({ id: created.product.id, expectedVersion: i + 1, patch: { title: `T${i}` } })
    const def = await listProductAuditCore(db, ctx, { productId: created.product.id })
    expect(def).toMatchObject({ total: 5, page: 1, pageSize: 25, pageCount: 1 })
    expect(def.items).toHaveLength(5)
    const small = await listProductAuditCore(db, ctx, { productId: created.product.id, page: 2, pageSize: 2 })
    expect(small).toMatchObject({ total: 5, page: 2, pageSize: 2, pageCount: 3 })
    expect(small.items).toHaveLength(2)
    const capped = await listProductAuditCore(db, ctx, { productId: created.product.id, pageSize: 100 })
    expect(capped.pageSize).toBe(100)
    expect((await listProductAuditCore(db, ctx, { productId: created.product.id, pageSize: 150 })).pageSize).toBe(100) // the core clamps even when the schema was bypassed
  })
})
