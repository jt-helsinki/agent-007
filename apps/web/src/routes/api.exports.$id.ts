import { createFileRoute } from '@tanstack/react-router'
import { Readable } from 'node:stream'
import { getDb } from '@marketplace/db'
import { serveExportCore } from '../server/report-export.core'
import { toPublicError } from '../server/public-errors'
import { jsonError, routeContext } from '../server/route-auth'
import { getStorage } from '../server/storage'

// GET /api/exports/<exportId>: the ONLY way a report export file leaves the server (docs/storage.md, docs/reporting.md). Authenticated, workspace-scoped:
// 404 for unknown AND foreign ids, 409 while not ready or failed, 410 once expired; key, size and hash from the database row, always an attachment.
async function handle({ request, params }: { request: Request; params: { id: string } }) {
  const auth = await routeContext(request, { mutating: false })
  if ('response' in auth) return auth.response
  try {
    const result = await serveExportCore({ db: getDb(), storage: await getStorage() }, auth.ctx, params.id)
    if (result.status !== 200) return jsonError(result.status, result.code)
    return new Response(Readable.toWeb(result.stream) as ReadableStream, { status: 200, headers: result.headers })
  } catch (error) {
    toPublicError('serveExport', error)
    return jsonError(500, 'internal_error')
  }
}

export const Route = createFileRoute('/api/exports/$id')({
  server: { handlers: { GET: handle } },
})
