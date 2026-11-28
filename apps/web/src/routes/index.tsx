import { useLiveQuery } from '@tanstack/react-db'
import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { Button } from '@/components/base/buttons/button'
import { draftCollection } from '../collections'
import { createDraft, updateDraft } from '../server/drafts'

// TanStack DB collections are client-only, so this route renders in the browser.
export const Route = createFileRoute('/')({
  ssr: false,
  loader: async () => {
    await draftCollection.preload()
    return null
  },
  component: DraftsPage,
})

function DraftsPage() {
  const { data } = useLiveQuery((q) => q.from({ draft: draftCollection }))
  const [message, setMessage] = useState<string | null>(null)

  async function edit(id: string, title: string) {
    setMessage(null)
    try {
      await draftCollection.update(id, (draft) => {
        draft.title = `${title}!`
      }).when('settled')
    } catch (error) {
      setMessage(error instanceof Error ? `Rolled back: ${error.message}` : 'Rolled back')
    }
  }

  // Spike demo: change the row on the server first, so the next edit carries a stale version and gets HTTP 409.
  async function editStale(id: string, title: string, version: number) {
    await updateDraft({ data: { id, title: `${title} (changed elsewhere)`, expectedVersion: version } })
    await edit(id, title)
  }

  return (
    <main className="mx-auto max-w-2xl space-y-4 p-6">
      <h1 className="text-display-xs font-semibold">Drafts (F01 spike)</h1>
      <Button
        size="md"
        onPress={async () => {
          await createDraft({ data: { title: `Draft ${new Date().toISOString().slice(11, 19)}` } })
          await draftCollection.utils.refetch()
        }}
      >
        New draft
      </Button>
      <ul className="space-y-2">
        {data.map((draft) => (
          <li key={draft.id} className="flex items-center gap-3">
            <span data-testid="title">{draft.title}</span>
            <span className="text-tertiary text-sm">v{draft.version}</span>
            <Button size="sm" color="secondary" onPress={() => edit(draft.id, draft.title)}>
              Edit
            </Button>
            <Button size="sm" color="secondary-destructive" onPress={() => editStale(draft.id, draft.title, draft.version)}>
              Edit with stale version
            </Button>
          </li>
        ))}
      </ul>
      {message && (
        <p role="alert" className="text-error-primary">
          {message}
        </p>
      )}
    </main>
  )
}
