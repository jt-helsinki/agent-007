export class TooLargeError extends Error {
  constructor() {
    super('too_large')
    this.name = 'TooLargeError'
  }
}

/**
 * Reads a request body into memory, refusing as soon as it exceeds `maxBytes` (a declared Content-Length over the cap is refused
 * before reading anything; a chunked body is cut off when the running total passes it). The stream is cancelled on refusal.
 */
export async function readBodyLimited(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) throw new TooLargeError()
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new TooLargeError()
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
