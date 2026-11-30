// Canonical JSON and SHA-256, so payload hashes (listing_revisions.payload_hash, AI input hashes) are stable across runs, machines
// and key order. Pure TypeScript with no Node import, so the package also runs in the browser.

export type CanonicalValue =
  | null
  | boolean
  | number // safe integers only: floats are refused
  | bigint // written as a decimal STRING (this is how money minor units are hashed)
  | string
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue | undefined }

/** True when the string has a lone (unpaired) surrogate. TextEncoder would silently turn it into U+FFFD and break injectivity. */
export const hasLoneSurrogate = (text: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)

export class CanonicalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CanonicalError'
  }
}

const MAX_DEPTH = 64

/**
 * Serialises to one deterministic string: object keys sorted by UTF-16 code unit order, no whitespace, strings escaped by
 * JSON.stringify (no Unicode normalisation: different code points hash differently), bigints as decimal strings, `-0` as `0`.
 * REFUSED with a CanonicalError: `undefined` (anywhere: an optional field must be omitted or null on purpose), floats, NaN,
 * Infinity, Date, Map, Set, functions, symbols, class instances, lone surrogates (in strings and keys), sparse arrays, objects
 * with symbol keys or getters/setters, cycles, and anything nested deeper than 64 levels (a primitive wrapped in 64 arrays is
 * accepted, 65 is refused). An own key named `__proto__` (as JSON.parse creates it) is an ordinary key.
 * Note that a bigint and the same digits as a string serialise identically: field types are fixed by the payload schema.
 */
export function canonicalJson(value: unknown): string {
  return write(value, 0, '$')
}

function write(value: unknown, depth: number, path: string): string {
  if (depth > MAX_DEPTH) throw new CanonicalError(`${path}: nested deeper than ${MAX_DEPTH} levels`)
  if (value === null) return 'null'
  switch (typeof value) {
    // Stryker disable next-line ConditionalExpression: a boolean falling through to the string case still serialises as true or false
    case 'boolean':
      return value ? 'true' : 'false'
    case 'string':
      if (hasLoneSurrogate(value)) throw new CanonicalError(`${path}: lone surrogate in string`)
      return JSON.stringify(value)
    case 'bigint':
      return JSON.stringify(value.toString())
    case 'number':
      if (!Number.isSafeInteger(value)) throw new CanonicalError(`${path}: only safe integers are allowed (no floats, NaN or Infinity)`)
      // Stryker disable next-line ConditionalExpression: String(-0) is already '0'
      return value === 0 ? '0' : String(value)
    case 'undefined':
      throw new CanonicalError(`${path}: undefined is not allowed (omit the key or use null)`)
    case 'object': {
      if (Array.isArray(value)) {
        const items: string[] = []
        for (let i = 0; i < value.length; i++) {
          if (!(i in value)) throw new CanonicalError(`${path}[${i}]: sparse arrays are not allowed`)
          items.push(write(value[i], depth + 1, `${path}[${i}]`))
        }
        return `[${items.join(',')}]`
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) throw new CanonicalError(`${path}: only plain objects and arrays are allowed`)
      if (Object.getOwnPropertySymbols(value).length > 0) throw new CanonicalError(`${path}: symbol keys are not allowed`)
      const entries = Object.keys(value as object).sort() // UTF-16 code unit order
      const parts: string[] = []
      for (const key of entries) {
        if (hasLoneSurrogate(key)) throw new CanonicalError(`${path}: lone surrogate in a key`)
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!
        if (!('value' in descriptor)) throw new CanonicalError(`${path}.${key}: getters and setters are not allowed`)
        const item: unknown = descriptor.value
        // Stryker disable next-line ConditionalExpression: without it write(undefined) throws the same message for the same path
        if (item === undefined) throw new CanonicalError(`${path}.${key}: undefined is not allowed (omit the key or use null)`)
        parts.push(`${JSON.stringify(key)}:${write(item, depth + 1, `${path}.${key}`)}`)
      }
      return `{${parts.join(',')}}`
    }
    default:
      throw new CanonicalError(`${path}: a ${typeof value} cannot be serialised`)
  }
}

// ---- SHA-256 (FIPS 180-4) ----

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n))

/** SHA-256 of a byte array, as 64 lowercase hex characters. */
export function sha256Bytes(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6)
  const data = new Uint8Array(paddedLength)
  data.set(bytes)
  data[bytes.length] = 0x80
  const view = new DataView(data.buffer)
  // Stryker disable next-line ArithmeticOperator,CallExpression: the high word of the bit length only differs for inputs of 512 MiB and more, and setUint32 wraps the product to zero anyway
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 2 ** 32))
  view.setUint32(paddedLength - 4, bitLength >>> 0)
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    // Stryker disable next-line EqualityOperator: w is a Uint32Array(64): a write to index 64 is dropped
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!
      const w2 = w[i - 2]!
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!]
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      hh = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h[0] = (h[0]! + a) >>> 0
    h[1] = (h[1]! + b) >>> 0
    h[2] = (h[2]! + c) >>> 0
    h[3] = (h[3]! + d) >>> 0
    h[4] = (h[4]! + e) >>> 0
    h[5] = (h[5]! + f) >>> 0
    h[6] = (h[6]! + g) >>> 0
    h[7] = (h[7]! + hh) >>> 0
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, '0')).join('')
}

/** SHA-256 of a string encoded as UTF-8, as 64 lowercase hex characters (the format of the `payload_hash` CHECK). */
export const sha256Hex = (text: string): string => sha256Bytes(new TextEncoder().encode(text))

/** Hash of the canonical JSON of a value. */
export const hashCanonical = (value: unknown): string => sha256Hex(canonicalJson(value))
