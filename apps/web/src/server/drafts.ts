import { createServerFn } from '@tanstack/react-start'
import { setResponseStatus } from '@tanstack/react-start/server'
import { z } from 'zod'
import { getDb } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { createDraft as createDraftRow, listDrafts as listDraftRows, updateDraft as updateDraftRow } from './drafts.core'

// Every function lists requireAuth (task F04); test/server-fn-guard.test.ts fails when one does not.
// The spike_draft table has no owner column: per-owner checks arrive with the real schema in task I01 and
// must use context.user.id. The error message doubles as a stable code ('stale_version', 'not_found') and the HTTP status is set
// separately; the typed error envelope in architecture §9 will replace this convention.
export const listDrafts = createServerFn({ method: 'GET' })
  .middleware([requireAuth])
  .handler(async () => listDraftRows(getDb()))

export const createDraft = createServerFn({ method: 'POST' })
  .middleware([requireAuth])
  .validator(z.object({ title: z.string().trim().min(1).max(200) }))
  .handler(async ({ data }) => createDraftRow(getDb(), data.title))

export const updateDraft = createServerFn({ method: 'POST' })
  .middleware([requireAuth])
  .validator(z.object({ id: z.uuid(), title: z.string().trim().min(1).max(200), expectedVersion: z.number().int().positive() }))
  .handler(async ({ data }) => {
    const result = await updateDraftRow(getDb(), data)
    if (!result.ok) {
      // The client only sees the thrown message, so it is a stable code, not an internal detail.
      setResponseStatus(result.reason === 'stale_version' ? 409 : 404)
      throw new Error(result.reason)
    }
    return result.row
  })
