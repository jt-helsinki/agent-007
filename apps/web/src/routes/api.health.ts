import { createFileRoute } from '@tanstack/react-router'
import { sql } from 'drizzle-orm'
import { getDb } from '@marketplace/db'

export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      GET: async () => {
        try {
          await getDb().execute(sql`select 1`)
          return Response.json({ status: 'ok' })
        } catch {
          // No detail in the response: health endpoints must not leak connection information.
          return Response.json({ status: 'unavailable' }, { status: 503 })
        }
      },
    },
  },
})
