/**
 * Process-wide limit on uploads in flight: 1 running + 2 waiting = 3. It is taken in the upload ROUTE before the body is read, so a
 * 4th concurrent upload costs no memory at all (503 `busy` at once, before `readBodyLimited`, the storage `put` or any write). Each
 * admitted upload can hold the file about three times in memory (body chunks, parsed form, bytes) while the derivation mutex lets one
 * derive at a time; this bounds the total against the 768m web container (docs/storage.md, AGENTS.md *Product data layer*).
 */
export const MAX_UPLOADS_IN_FLIGHT = 3

let inFlight = 0

/** Returns a release function, or null when the limit is reached. Call the release in a `finally`. */
export function tryAcquireUpload(): (() => void) | null {
  if (inFlight >= MAX_UPLOADS_IN_FLIGHT) return null
  inFlight++
  let released = false
  return () => {
    if (!released) {
      released = true
      inFlight--
    }
  }
}

export const uploadsInFlight = () => inFlight
