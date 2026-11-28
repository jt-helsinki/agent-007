import { afterAll, describe, expect, it } from 'vitest'
import { createDraft, listDrafts, updateDraft } from '../src/server/drafts.core'
import { openTestDb } from './test-db'

const { db, close } = openTestDb()
afterAll(close)

describe('drafts against real PostgreSQL', () => {
  it('creates and lists a draft', async () => {
    const created = await createDraft(db, 'round trip')
    expect(created.version).toBe(1)
    const rows = await listDrafts(db)
    expect(rows.find((row) => row.id === created.id)?.title).toBe('round trip')
  })

  it('updates when the expected version matches and bumps the version', async () => {
    const created = await createDraft(db, 'before')
    const result = await updateDraft(db, { id: created.id, title: 'after', expectedVersion: 1 })
    expect(result).toMatchObject({ ok: true, row: { title: 'after', version: 2 } })
  })

  it('rejects a stale version and leaves the row unchanged', async () => {
    const created = await createDraft(db, 'original')
    await updateDraft(db, { id: created.id, title: 'newer', expectedVersion: 1 })
    const stale = await updateDraft(db, { id: created.id, title: 'lost update', expectedVersion: 1 })
    expect(stale).toEqual({ ok: false, reason: 'stale_version' })
    const row = (await listDrafts(db)).find((r) => r.id === created.id)
    expect(row).toMatchObject({ title: 'newer', version: 2 })
  })

  it('reports not_found for an unknown id', async () => {
    const result = await updateDraft(db, { id: '00000000-0000-4000-8000-000000000000', title: 'x', expectedVersion: 1 })
    expect(result).toEqual({ ok: false, reason: 'not_found' })
  })

  it('lists drafts oldest-update first, so an edited draft moves after an untouched one', async () => {
    const a = await createDraft(db, 'order A')
    const b = await createDraft(db, 'order B')
    await updateDraft(db, { id: a.id, title: 'order A edited', expectedVersion: 1 })
    const ids = (await listDrafts(db)).map((r) => r.id).filter((id) => id === a.id || id === b.id)
    expect(ids).toEqual([b.id, a.id])
  })

  it('lets only one of two concurrent writers with the same version win', async () => {
    const created = await createDraft(db, 'race')
    const results = await Promise.all([
      updateDraft(db, { id: created.id, title: 'writer A', expectedVersion: 1 }),
      updateDraft(db, { id: created.id, title: 'writer B', expectedVersion: 1 }),
    ])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'stale_version' }])
  })
})
