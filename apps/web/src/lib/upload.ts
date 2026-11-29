// Browser side of the upload: POST /api/products/<id>/images with ONE file in the multipart field `file` (photos) or the file as the raw body (videos, task C09; docs/ui-data-contract.md).
// XMLHttpRequest is used because `fetch` cannot report upload progress. The same-origin Origin header is sent by the browser itself.
import type { ProductImageDto } from '../server/product-dto'
import { isRetryableCode, messageForCode, NETWORK_MESSAGE } from './messages'

import { ACCEPTED_TYPES, isVideoFile, MAX_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_BYTES } from './limits'

export { ACCEPTED_TYPES, MAX_IMAGES, MAX_UPLOAD_BYTES } from './limits'

export type UploadOutcome =
  | { ok: true; image: ProductImageDto; productVersion: number; derivativesFailed: boolean }
  | { ok: false; code: string | undefined; status: number; message: string; retryable: boolean }

/** Early, advisory check so an obviously wrong file never leaves the browser. The server decides by the file's bytes. */
export function precheckFile(file: Pick<File, 'type' | 'size'> & { name?: string }): { code: string; message: string } | null {
  if (isVideoFile({ type: file.type, name: file.name ?? '' })) {
    if (file.size === 0) return { code: 'video_empty', message: messageForCode('video_empty') }
    if (file.size > MAX_VIDEO_UPLOAD_BYTES) return { code: 'video_too_large', message: messageForCode('video_too_large') }
    return null
  }
  if (file.size === 0) return { code: 'image_empty', message: messageForCode('image_empty') }
  if (file.size > MAX_UPLOAD_BYTES) return { code: 'image_too_large', message: messageForCode('image_too_large') }
  if (file.type && !(ACCEPTED_TYPES as readonly string[]).includes(file.type)) return { code: 'image_unsupported_type', message: messageForCode('image_unsupported_type') }
  return null
}

type XhrLike = {
  open(method: string, url: string): void
  setRequestHeader?(name: string, value: string): void
  send(body: FormData | File): void
  abort(): void
  status: number
  responseText: string
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null }
  onload: (() => void) | null
  onerror: (() => void) | null
  onabort: (() => void) | null
  withCredentials: boolean
}

export function uploadImage(
  productId: string,
  file: File,
  options: { onProgress?: (fraction: number) => void; signal?: AbortSignal; createXhr?: () => XhrLike } = {},
): Promise<UploadOutcome> {
  return new Promise((resolve) => {
    const xhr = options.createXhr ? options.createXhr() : (new XMLHttpRequest() as unknown as XhrLike)
    const fail = (status: number, code: string | undefined, message?: string): void =>
      resolve({ ok: false, code, status, message: message ?? messageForCode(code), retryable: isRetryableCode(code) })
    xhr.open('POST', `/api/products/${encodeURIComponent(productId)}/images`)
    xhr.withCredentials = true
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) options.onProgress?.(Math.min(1, event.loaded / event.total))
    }
    xhr.onload = () => {
      let body: unknown
      try {
        body = JSON.parse(xhr.responseText)
      } catch {
        body = undefined
      }
      const record = (body ?? {}) as { image?: ProductImageDto; productVersion?: number; error?: string }
      if (xhr.status === 201 && record.image && typeof record.productVersion === 'number') {
        resolve({ ok: true, image: record.image, productVersion: record.productVersion, derivativesFailed: record.image.state === 'derivatives_failed' })
        return
      }
      fail(xhr.status, typeof record.error === 'string' ? record.error : xhr.status === 503 ? 'busy' : undefined)
    }
    xhr.onerror = () => fail(0, undefined, NETWORK_MESSAGE)
    xhr.onabort = () => fail(0, 'aborted', 'Upload cancelled.')
    options.signal?.addEventListener('abort', () => xhr.abort(), { once: true })
    if (isVideoFile(file)) {
      // Task C09: a video is sent as the RAW body (the server streams it to storage; multipart would have to be buffered to be parsed).
      // The declared type only selects the path; the server decides the real type from the file's bytes.
      xhr.setRequestHeader?.('Content-Type', file.type || 'application/octet-stream')
      xhr.send(file)
      return
    }
    const form = new FormData()
    form.append('file', file)
    xhr.send(form)
  })
}
