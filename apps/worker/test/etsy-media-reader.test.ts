// The Etsy adapter's photo source (task E04a), on real PostgreSQL, a real FilesystemStorage and the real jSquash derivation: only the web-1600 derivative leaves,
// never the original; another workspace's image is unknown; a damaged or unfinished image is a code, never bytes.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { imageIdForTelegramFile, parseImageVariants } from '@marketplace/db'
import { createStorageMediaReader, ETSY_PHOTO_VARIANT } from '../src/etsy/media-reader.ts'
import { mediaDeriveImage } from '../src/tasks/media-derive.ts'
import { mediaDownloadFile } from '../src/tasks/media-download.ts'
import { fixture, imageRows, makeContext, makeServices, makeVideo, seedFile, seedProduct, type Harness } from '../test-support/media.ts'
import { newWorkspace, openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

let h: Handles
let workspaceId: string
let tmp: string
let env: Harness
before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await h?.close()
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  workspaceId = await newWorkspace(h.owner)
  tmp = mkdtempSync(join(tmpdir(), 'etsy-media-'))
  env = makeServices(tmp)
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

const account = async (ws = workspaceId) =>
  (await h.owner.query(`insert into marketplace_accounts (workspace_id, provider_key, display_name, external_account_id, environment, enabled) values ($1, 'etsy', 'Shop', $2, 'production', true) returning id`, [ws, `shop-${randomUUID()}`])).rows[0].id as string
const reader = () => createStorageMediaReader({ db: h.appDb, storage: env.storage })

/** An uploaded, derived image of the first workspace. */
async function derived(bytes: Uint8Array = fixture('photo.jpg')) {
  const s = await seedProduct(h.owner, workspaceId)
  const fileRowId = await seedFile(h.owner, s, 'FILEID-SECRET-x')
  env.fake.add('FILEID-SECRET-x', bytes)
  await mediaDownloadFile({ workspaceId, fileRowId }, makeContext(h.appDb, env.services))
  const imageId = imageIdForTelegramFile(fileRowId)
  await mediaDeriveImage({ workspaceId, imageId }, makeContext(h.appDb, env.services))
  return { s, imageId, fileRowId }
}

describe('Etsy media reader', { skip: skipDb }, () => {
  test('returns the web-1600 derivative with its type, matching the stored hash, and not the original', async () => {
    const { s, imageId } = await derived()
    const accountId = await account()
    const got = await reader().read(imageId, undefined, accountId)
    assert.equal(got.ok, true)
    if (!got.ok) return
    const [row] = await imageRows(h.owner, s.productId)
    const variant = parseImageVariants(row!.variants).find((v) => v.variant === ETSY_PHOTO_VARIANT)!
    assert.equal(got.mimeType, variant.mime)
    assert.equal(got.bytes.length, variant.bytes)
    assert.equal(createHash('sha256').update(got.bytes).digest('hex'), variant.sha256)
    assert.notEqual(variant.sha256, row!.sha256, 'the derivative is a different file from the original (metadata dropped)')
  })

  test('an image of another workspace, an unknown image, a malformed id and a missing account are all not_found', async () => {
    const { imageId } = await derived()
    const otherWs = await newWorkspace(h.owner).catch(() => null)
    const mine = await account()
    assert.deepEqual(await reader().read(randomUUID(), undefined, mine), { ok: false, code: 'not_found' })
    assert.deepEqual(await reader().read('not-a-uuid', undefined, mine), { ok: false, code: 'not_found' })
    assert.deepEqual(await reader().read(imageId, undefined, undefined), { ok: false, code: 'not_found' })
    assert.deepEqual(await reader().read(imageId, undefined, randomUUID()), { ok: false, code: 'not_found' })
    assert.deepEqual(await reader().read(imageId, undefined, 'x'), { ok: false, code: 'not_found' })
    // a second workspace cannot exist in the real schema (workspaces_single); when it can, its account still must not see the first one's image
    if (otherWs) {
      const theirs = await account(otherWs)
      assert.deepEqual(await reader().read(imageId, undefined, theirs), { ok: false, code: 'not_found' })
    }
  })

  test('an image whose derivation is still pending is unavailable (retry later); one that failed is not_found, and its ORIGINAL is never sent', async () => {
    const { s, imageId } = await derived()
    const accountId = await account()
    await h.owner.query(`update product_images set upload_state = 'pending', variants = '[]'::jsonb where product_id = $1`, [s.productId])
    assert.deepEqual(await reader().read(imageId, undefined, accountId), { ok: false, code: 'unavailable' })
    await h.owner.query(`update product_images set upload_state = 'failed' where product_id = $1`, [s.productId])
    assert.deepEqual(await reader().read(imageId, undefined, accountId), { ok: false, code: 'not_found' })
  })

  test('a derivative whose file is missing or whose content no longer matches the stored hash is unavailable, never wrong bytes', async () => {
    const { s, imageId } = await derived()
    const accountId = await account()
    const [row] = await imageRows(h.owner, s.productId)
    const variant = parseImageVariants(row!.variants).find((v) => v.variant === ETSY_PHOTO_VARIANT)!
    await h.owner.query(`update product_images set variants = (select jsonb_agg(case when e->>'variant' = $2 then jsonb_set(e, '{sha256}', to_jsonb($3::text)) else e end) from jsonb_array_elements(variants) e) where product_id = $1`, [s.productId, ETSY_PHOTO_VARIANT, 'a'.repeat(64)])
    assert.deepEqual(await reader().read(imageId, undefined, accountId), { ok: false, code: 'unavailable' })
    await env.storage.delete(variant.key)
    assert.deepEqual(await reader().read(imageId, undefined, accountId), { ok: false, code: 'unavailable' })
  })

  test('is unavailable without a storage or when already aborted', async () => {
    const { imageId } = await derived()
    const accountId = await account()
    assert.deepEqual(await createStorageMediaReader({ db: h.appDb, storage: null }).read(imageId, undefined, accountId), { ok: false, code: 'unavailable' })
    assert.deepEqual(await reader().read(imageId, AbortSignal.abort(), accountId), { ok: false, code: 'unavailable' })
  })

  test('a video is not_found (a listing photo is an image)', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const fileRowId = await seedFile(h.owner, s, 'FILEID-VIDEO-x', 'video')
    env.fake.add('FILEID-VIDEO-x', makeVideo('mp4'))
    await mediaDownloadFile({ workspaceId, fileRowId }, makeContext(h.appDb, env.services))
    const [row] = await imageRows(h.owner, s.productId)
    assert.equal(row!.media_kind, 'video')
    assert.deepEqual(await reader().read(row!.id as string, undefined, await account()), { ok: false, code: 'not_found' })
  })
})
