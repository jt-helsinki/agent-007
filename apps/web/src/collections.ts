import { QueryClient } from '@tanstack/query-core'
import { queryCollectionOptions } from '@tanstack/query-db-collection'
import { createCollection } from '@tanstack/react-db'
import type { DraftRow } from './server/drafts.core'
import { listDrafts, updateDraft } from './server/drafts'

export type DraftSource = {
  queryClient: QueryClient
  queryKey?: readonly unknown[]
  list: () => Promise<DraftRow[]>
  update: (input: { id: string; title: string; expectedVersion: number }) => Promise<unknown>
}

/**
 * Client-only TanStack DB collection of drafts. An edit shows up immediately (optimistic); if the server
 * rejects it (for example a stale version, HTTP 409) the thrown error rolls the change back automatically.
 * onUpdate must refetch after a successful write, otherwise the optimistic value reverts anyway.
 *
 * A factory so tests run the SAME wiring against the real data functions. The app instance below is a
 * module-level singleton, which is only safe because every route that uses it is `ssr: false` and because
 * sign-in and sign-out end in a full page load (window.location), which discards this module state. Do not
 * switch those to client-side navigation without creating collections per session (F04).
 */
export function createDraftCollection({ queryClient, queryKey = ['spike-drafts'], list, update }: DraftSource) {
  return createCollection(
    queryCollectionOptions({
      queryKey,
      queryFn: list,
      queryClient,
      getKey: (draft: DraftRow) => draft.id,
      onUpdate: async ({ transaction, collection }) => {
        const mutation = transaction.mutations[0]
        if (!mutation) return
        await update({
          id: String(mutation.key),
          title: mutation.modified.title,
          expectedVersion: mutation.original.version,
        })
        await collection.utils.refetch()
      },
    }),
  )
}

export const queryClient = new QueryClient()

export const draftCollection = createDraftCollection({
  queryClient,
  list: () => listDrafts(),
  update: (input) => updateDraft({ data: input }),
})
