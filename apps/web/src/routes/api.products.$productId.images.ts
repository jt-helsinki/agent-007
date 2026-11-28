import { createFileRoute } from '@tanstack/react-router'
import { getDb, ProductError } from '@marketplace/db'
import { WEB_IMAGE_LIMITS } from '../server/image-derive'
import { PRODUCT_ERROR_STATUS } from '../server/fn-errors'
import { uploadProductImageCore } from '../server/images.core'
import { PublicError, toPublicError } from '../server/public-errors'
import { jsonError, routeContext } from '../server/route-auth'
import { getStorage } from '../server/storage'
import { readBodyLimited, TooLargeError } from '../server/read-body'
import { tryAcquireUpload } from '../server/upload-limiter'

// POST /api/products/<productId>/images (multipart/form-data, one file in the field `file`). Same-origin, authenticated, workspace
// scoped. The size cap is enforced while reading, before anything is parsed or stored. Answers 201 `{ image, productVersion }`.
const MULTIPART_OVERHEAD = 64 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

async function post({ request, params }: { request: Request; params: { productId: string } }) {
  const auth = await routeContext(request, { mutating: true })
  if ('response' in auth) return auth.response
  if (!UUID.test(params.productId)) return jsonError(404, 'not_found')
  const type = request.headers.get('content-type') ?? ''
  if (!/^multipart\/form-data;\s*boundary=/i.test(type)) return jsonError(415, 'image_unsupported_type')
  // Decided BEFORE anything is read or written: more than 1 running + 2 waiting uploads would multiply the memory held for bodies.
  const release = tryAcquireUpload()
  if (!release) return jsonError(503, 'busy')
  try {
    const body = await readBodyLimited(request, WEB_IMAGE_LIMITS.maxBytes + MULTIPART_OVERHEAD)
    let form: FormData
    try {
      form = await new Response(body as unknown as BodyInit, { headers: { 'content-type': type } }).formData()
    } catch {
      return jsonError(400, 'image_empty') // only a body that is not valid multipart; any other failure below is a real error
    }
    const file = form.get('file')
    if (!(file instanceof File) || file.size === 0) return jsonError(400, 'image_empty')
    const bytes = new Uint8Array(await file.arrayBuffer())
    const result = await uploadProductImageCore({ db: getDb(), storage: await getStorage() }, auth.ctx, params.productId, bytes)
    return Response.json(result, { status: 201, headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    if (error instanceof TooLargeError) return jsonError(413, 'image_too_large')
    if (error instanceof ProductError) return jsonError(PRODUCT_ERROR_STATUS[error.code], error.code)
    if (error instanceof PublicError) return jsonError(error.status ?? 400, error.message)
    toPublicError('uploadProductImage', error)
    return jsonError(500, 'internal_error')
  } finally {
    release()
  }
}

export const Route = createFileRoute('/api/products/$productId/images')({
  server: { handlers: { POST: post } },
})
