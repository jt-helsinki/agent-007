import { createFileRoute } from '@tanstack/react-router'
import { Readable } from 'node:stream'
import { getDb, ProductError } from '@marketplace/db'
import { WEB_IMAGE_LIMITS } from '../server/image-derive'
import { PRODUCT_ERROR_STATUS } from '../server/fn-errors'
import { uploadProductImageCore, uploadProductVideoCore } from '../server/images.core'
import { videoMaxBytes } from '../config'
import { PublicError, toPublicError } from '../server/public-errors'
import { jsonError, routeContext } from '../server/route-auth'
import { getStorage } from '../server/storage'
import { readBodyLimited, TooLargeError } from '../server/read-body'
import { tryAcquireUpload, tryAcquireVideoUpload } from '../server/upload-limiter'
import { ensureRequestTimeout, guardedBody, VIDEO_IDLE_TIMEOUT_MS, videoDeadlineMs } from '../server/video-stream'

// POST /api/products/<productId>/images. Same-origin, authenticated, workspace scoped. Answers 201 `{ image, productVersion }`.
//  - PHOTO: multipart/form-data, one file in the field `file`. The size cap is enforced while reading, before anything is parsed or stored.
//  - VIDEO (task C09): the RAW body is the file (Content-Type video/mp4, video/quicktime, video/webm or application/octet-stream),
//    STREAMED to storage with the configured cap (MEDIA_VIDEO_MAX_MB, default 200 MiB): never buffered, never parsed as multipart. The
//    declared type only selects this path; the container bytes decide the real type (`inspectVideo`). Its own limiter (1 slot), a 60 s idle
//    timeout and an overall deadline (5 to 30 minutes, scaled to the cap).
const MULTIPART_OVERHEAD = 64 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const RAW_UPLOAD_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'application/octet-stream'])

function fail(error: unknown) {
  if (error instanceof TooLargeError) return jsonError(413, 'image_too_large')
  if (error instanceof ProductError) return jsonError(PRODUCT_ERROR_STATUS[error.code], error.code)
  if (error instanceof PublicError) return jsonError(error.status ?? 400, error.message)
  toPublicError('uploadProductImage', error)
  return jsonError(500, 'internal_error')
}

async function postVideo(request: Request, productId: string, ctx: import('../server/ctx').Ctx) {
  // Its OWN limiter (one slot): a video upload can run for minutes and must not take one of the three photo slots.
  const release = tryAcquireVideoUpload()
  if (!release) {
    await request.body?.cancel().catch(() => undefined)
    return jsonError(503, 'busy')
  }
  let source: Readable | undefined
  const guard = { timedOut: false }
  try {
    const maxBytes = videoMaxBytes()
    // A declared length over the cap is refused before a byte is read; a chunked body is cut off by storage.put at the cap.
    const declared = Number(request.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) return jsonError(413, 'video_too_large')
    if (!request.body) return jsonError(400, 'video_empty')
    const deadlineMs = videoDeadlineMs(maxBytes)
    // Node's default requestTimeout (300 s) would end a legitimate slow upload of a large file: raise it to the deadline plus a minute.
    ensureRequestTimeout(request, deadlineMs + 60_000)
    source = Readable.fromWeb(request.body as never)
    const body = guardedBody(source, { idleMs: VIDEO_IDLE_TIMEOUT_MS, deadlineMs, state: guard })
    const result = await uploadProductVideoCore({ db: getDb(), storage: await getStorage() }, ctx, productId, body, maxBytes)
    return Response.json(result, { status: 201, headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    if (guard.timedOut) return jsonError(408, 'video_timeout')
    return fail(error)
  } finally {
    // EVERY exit releases the request body (a refusal must not leave it half read on the socket) and the slot.
    if (source) source.destroy()
    else await request.body?.cancel().catch(() => undefined)
    release()
  }
}

async function post({ request, params }: { request: Request; params: { productId: string } }) {
  const auth = await routeContext(request, { mutating: true })
  if ('response' in auth) return auth.response
  if (!UUID.test(params.productId)) return jsonError(404, 'not_found')
  const type = request.headers.get('content-type') ?? ''
  if (RAW_UPLOAD_TYPES.has(type.split(';')[0]!.trim().toLowerCase())) return postVideo(request, params.productId, auth.ctx)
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
    return fail(error)
  } finally {
    release()
  }
}

export const Route = createFileRoute('/api/products/$productId/images')({
  server: { handlers: { POST: post } },
})
