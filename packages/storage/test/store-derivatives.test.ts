import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { FilesystemStorage } from '../src/index.ts'
import { deriveAndStore, deriveImage, storeDerivatives } from '../src/derive.ts'

const root = mkdtempSync(join(tmpdir(), 'mm-store-deriv-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const ids = { workspaceId: '11111111-1111-4111-8111-111111111111', productId: '22222222-2222-4222-8222-222222222222', imageId: '33333333-3333-4333-8333-333333333333' }
const photo = new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'photo.jpg')))

describe('storeDerivatives / deriveAndStore (shared by the web upload path and the C03 worker)', () => {
  it('writes each variant under its derivative key and returns the product_images.variants records and the keys it created', async () => {
    const storage = new FilesystemStorage(join(root, 'a'))
    const { variants } = await deriveImage(photo)
    const r = await storeDerivatives(storage, { ...ids, derived: variants })
    expect(r.variants.map((v) => v.variant)).toEqual(['thumb-320', 'web-1600'])
    expect(r.variants[0]).toMatchObject({ key: `derivatives/${ids.workspaceId}/${ids.productId}/${ids.imageId}/thumb-320.jpg`, mime: 'image/jpeg', bytes: variants[0]!.bytes.byteLength, sha256: variants[0]!.sha256 })
    expect(r.created).toEqual(r.variants.map((v) => v.key))
    for (const v of r.variants) expect(await storage.exists(v.key)).toBe(true)
  })

  it('is idempotent (a retry creates nothing) and refuses a different file under an existing key, reporting what it created', async () => {
    const storage = new FilesystemStorage(join(root, 'b'))
    const first = await deriveAndStore(storage, { ...ids, bytes: photo })
    const again = await deriveAndStore(storage, { ...ids, bytes: photo })
    expect(again.created).toEqual([])
    expect(again.variants).toEqual(first.variants)
    const { variants } = await deriveImage(photo)
    const tampered = [variants[0]!, { ...variants[1]!, sha256: 'a'.repeat(64) }]
    const storage2 = new FilesystemStorage(join(root, 'c'))
    await storeDerivatives(storage2, { ...ids, derived: [variants[0]!, variants[1]!] })
    await expect(storeDerivatives(storage2, { ...ids, derived: tampered })).rejects.toMatchObject({ code: 'checksum_mismatch', created: [] })
  })
})
