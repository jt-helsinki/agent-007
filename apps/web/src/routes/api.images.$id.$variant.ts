import { createFileRoute } from '@tanstack/react-router'
import { Readable } from 'node:stream'
import { getDb } from '@marketplace/db'
import { serveImageCore } from '../server/images.core'
import { toPublicError } from '../server/public-errors'
import { jsonError, routeContext } from '../server/route-auth'
import { getStorage } from '../server/storage'

// GET /api/images/<imageId>/<variant>: the ONLY way a stored image leaves the server (docs/storage.md, authorisation contract).
// Videos (task C09) honour one `Range` (206/416, bounded) so the browser can seek. `?download=1` only changes Content-Disposition to attachment with a generated name (task C08).
// variant = `original`, `thumb-320`, `web-1600` (whatever the row lists). Authenticated, workspace-scoped, 404 for unknown AND
// foreign ids, key/mime/size/hash from the database row, no path or key in any answer.
async function handle({ request, params }: { request: Request; params: { id: string; variant: string } }) {
  const auth = await routeContext(request, { mutating: false })
  if ('response' in auth) return auth.response
  try {
    const result = await serveImageCore({ db: getDb(), storage: await getStorage() }, auth.ctx, params.id, params.variant, request.headers.get('if-none-match'), {
      download: new URL(request.url).searchParams.get('download') === '1', range: request.headers.get('range'), ifRange: request.headers.get('if-range'),
    })
    if (result.status === 404) return jsonError(404, 'not_found')
    if (result.status === 304 || result.status === 416) return new Response(null, { status: result.status, headers: result.headers })
    return new Response(Readable.toWeb(result.stream) as ReadableStream, { status: result.status, headers: result.headers })
  } catch (error) {
    toPublicError('serveImage', error)
    return jsonError(500, 'internal_error')
  }
}

export const Route = createFileRoute('/api/images/$id/$variant')({
  server: { handlers: { GET: handle } },
})
