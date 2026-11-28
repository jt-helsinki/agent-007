import { QueryClient } from '@tanstack/query-core'
import { afterAll, describe, expect, it } from 'vitest'
import { createDraftCollection } from '../src/collections'
import { createDraft, listDrafts, updateDraft } from '../src/server/drafts.core'
import { openTestDb } from './test-db'

const { db, close } = openTestDb()
afterAll(close)

/**
 * The REAL collection wiring from src/collections.ts, with the real data functions on real PostgreSQL in
 * place of the HTTP server function. `gate` can hold the write so the optimistic state is observed while
 * the server has not answered yet.
 */
function drafts(label: string, gate?: Promise<void>) {
  return createDraftCollection({
    queryClient: new QueryClient(),
    queryKey: [label],
    list: () => listDrafts(db),
    update: async (input) => {
      await gate
      const result = await updateDraft(db, input)
      if (!result.ok) throw new Error(result.reason) // what the server function does (plus the HTTP status)
      return result.row
    },
  })
}

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))
  return { promise, release }
}

describe('optimistic draft mutation (TanStack DB) on real PostgreSQL', () => {
  it('shows the edit before the server answers, then keeps it once the server accepts it', async () => {
    const created = await createDraft(db, 'accepted')
    const hold = deferred()
    const collection = drafts('accepted', hold.promise)
    await collection.preload()

    const tx = collection.update(created.id, (draft) => {
      draft.title = 'accepted (edited)'
    })
    // The write is held, so the server has not seen it: this is the optimistic state.
    expect(collection.get(created.id)?.title).toBe('accepted (edited)')
    expect(['completed', 'failed']).not.toContain(tx.state)
    expect((await listDrafts(db)).find((r) => r.id === created.id)?.title).toBe('accepted')

    hold.release()
    await tx.when('settled')
    expect(tx.state).toBe('completed')
    expect(collection.get(created.id)).toMatchObject({ title: 'accepted (edited)', version: 2 }) // via the refetch
  })

  it('rolls the optimistic edit back when the server rejects a stale version', async () => {
    const created = await createDraft(db, 'stale')
    const bystander = await createDraft(db, 'bystander')
    const hold = deferred()
    const collection = drafts('stale', hold.promise)
    await collection.preload() // the collection now holds both rows at version 1

    await updateDraft(db, { id: created.id, title: 'changed elsewhere', expectedVersion: 1 }) // server is at version 2

    const tx = collection.update(created.id, (draft) => {
      draft.title = 'my edit'
    })
    expect(collection.get(created.id)?.title).toBe('my edit') // optimistic, write still held
    expect(['completed', 'failed']).not.toContain(tx.state)

    hold.release()
    await expect(tx.when('settled')).rejects.toThrow('stale_version')
    expect(tx.state).toBe('failed')
    expect(collection.get(created.id)).toMatchObject({ title: 'stale', version: 1 }) // rolled back to the held values
    expect(collection.get(bystander.id)).toMatchObject({ title: 'bystander', version: 1 }) // other rows untouched
    expect((await listDrafts(db)).find((r) => r.id === created.id)).toMatchObject({ title: 'changed elsewhere', version: 2 })
  })
})
