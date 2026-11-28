import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { deriveImage } from '../src/derive.ts'

// The WebP encoder is a WebAssembly module that returns null on failure. Replace it with one that always does.
vi.mock('@jsquash/webp/codec/enc/webp_enc.js', () => ({ default: async () => ({ encode: () => null }) }))

describe('deriveImage with a failing encoder', () => {
  it('maps a null encoder result to ImageRejectedError(corrupt)', async () => {
    const input = new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'photo.webp')))
    await expect(deriveImage(input)).rejects.toMatchObject({ name: 'ImageRejectedError', reason: 'corrupt' })
  })
})
