import { createServerFn } from '@tanstack/react-start'
import { setResponseStatus } from '@tanstack/react-start/server'
import { z } from 'zod'
import { getDb } from '../db/client'
import { createDraft as createDraftRow, listDrafts as listDraftRows, updateDraft as updateDraftRow } from './drafts.core'

// SPIKE: these server functions are unauthenticated by design. Task F04 must retrofit authentication and
// ownership checks onto every server function (architecture §11); do not copy this pattern.
// The error message doubles as a stable code ('stale_version', 'not_found') and the HTTP status is set
// separately; the typed error envelope in architecture §9 will replace this convention.
export const listDrafts = createServerFn({ method: 'GET' }).handler(async () => listDraftRows(getDb()))

export const createDraft = createServerFn({ method: 'POST' })
  .validator(z.object({ title: z.string().trim().min(1).max(200) }))
  .handler(async ({ data }) => createDraftRow(getDb(), data.title))

export const updateDraft = createServerFn({ method: 'POST' })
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
