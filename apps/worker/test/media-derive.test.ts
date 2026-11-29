// media.derive_image and the derivation thread (task C03), on real PostgreSQL, a real FilesystemStorage and the real jSquash codecs
// running in a worker_threads Worker. The download step (media-download.test.ts) is used to put originals in place.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { imageIdForTelegramFile, NonRetryableError, parseImageVariants } from '@marketplace/db'
import { ImageRejectedError, StorageError } from '@marketplace/storage'
import { deriveImage } from '@marketplace/storage/derive'
import { createThreadDeriver, DeriveInfrastructureError } from '../src/media/derive-pool.ts'
import { mediaDeriveImage } from '../src/tasks/media-derive.ts'
import { mediaDownloadFile } from '../src/tasks/media-download.ts'
import { fixture, imageRows, makeContext, makePng, makeServices, seedFile, seedProduct, type Harness } from '../test-support/media.ts'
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
  tmp = mkdtempSync(join(tmpdir(), 'derive-test-'))
  env = makeServices(tmp)
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

/** Downloads `bytes` through the real download handler; returns the pending image. */
async function stored(bytes: Uint8Array) {
  const s = await seedProduct(h.owner, workspaceId)
  const fileRowId = await seedFile(h.owner, s, 'FILEID-SECRET-x')
  env.fake.add('FILEID-SECRET-x', bytes)
  await mediaDownloadFile({ workspaceId, fileRowId }, makeContext(h.appDb, env.services))
  const [image] = await imageRows(h.owner, s.productId)
  assert.equal(image!.upload_state, 'pending')
  return { s, image: image!, imageId: imageIdForTelegramFile(fileRowId) }
}
const derive = (imageId: string, over: Parameters<typeof makeContext>[2] = {}, ws = workspaceId) =>
  mediaDeriveImage({ workspaceId: ws, imageId }, makeContext(h.appDb, env.services, over))
const keys = async () => (await env.storage.list()).map((e) => e.key)

describe('media.derive_image', { skip: skipDb }, () => {
  test('makes thumb-320 and web-1600 in a worker thread, stores them privately, marks the image uploaded; the original is untouched', async () => {
    const { s, image, imageId } = await stored(makePng(2000, 1000, 3))
    await derive(imageId)
    const [after] = await imageRows(h.owner, s.productId)
    assert.equal(after!.upload_state, 'uploaded')
    const variants = parseImageVariants(after!.variants)
    assert.deepEqual(variants.map((v) => [v.variant, v.width, v.height]), [['thumb-320', 320, 160], ['web-1600', 1600, 800]])
    for (const v of variants) {
      assert.equal(v.key, `derivatives/${workspaceId}/${s.productId}/${imageId}/${v.variant}.png`)
      const got = await env.storage.get(v.key, { verifySha256: v.sha256 })
      got.stream.destroy()
    }
    assert.equal(after!.storage_key, image.storage_key)
    assert.equal(after!.sha256, image.sha256)
    const original = await env.storage.get(image.storage_key, { verifySha256: image.sha256 })
    original.stream.destroy()
    // product version is NOT bumped by derivatives (they are not content)
    assert.equal((await h.owner.query('select version from products where id = $1', [s.productId])).rows[0].version, 2)
  })

  test('is idempotent: a second run is a no-op; after a crash before the row update, the rerun adopts the same derivative files', async () => {
    const { s, imageId } = await stored(fixture('photo.jpg'))
    await derive(imageId)
    const filesAfterFirst = await keys()
    const ctx = makeContext(h.appDb, env.services)
    await mediaDeriveImage({ workspaceId, imageId }, ctx)
    assert.deepEqual(ctx.lines, ['already derived'])
    // simulate "files written, row update lost"
    await h.owner.query(`update product_images set upload_state = 'pending', variants = '[]'::jsonb where product_id = $1`, [s.productId])
    await derive(imageId)
    assert.deepEqual(await keys(), filesAfterFirst, 'same keys, nothing new, nothing overwritten')
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'uploaded')
  })

  test('a corrupt image that passes the header check keeps its original and ends failed, permanently', async () => {
    const png = makePng(64, 64)
    const bad = Buffer.from(png)
    for (let i = 60; i < bad.length - 20; i++) bad[i] = (bad[i]! ^ 0x5a) & 255 // wreck the compressed data, keep signature/IHDR/IEND
    const { s, image, imageId } = await stored(bad)
    const error = await derive(imageId).then(() => assert.fail('expected failure'), (e: unknown) => e)
    assert.ok(error instanceof NonRetryableError)
    assert.match((error as Error).message, /^derive_rejected_corrupt$/)
    const [after] = await imageRows(h.owner, s.productId)
    assert.equal(after!.upload_state, 'failed')
    assert.deepEqual(after!.variants, [])
    assert.ok(await env.storage.exists(image.storage_key), 'the original is kept')
  })

  test('a transient derivation failure (thread crash, timeout) retries; only the LAST attempt marks the image failed', async () => {
    const { s, image, imageId } = await stored(fixture('photo.png'))
    env.services.derive = () => Promise.reject(new DeriveInfrastructureError('out_of_memory'))
    const first = await derive(imageId, { attempt: 1, maxAttempts: 3 }).then(() => assert.fail('x'), (e: unknown) => e)
    assert.ok(!(first instanceof NonRetryableError))
    assert.equal((first as Error).message, 'derivation failed: out_of_memory')
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'pending')
    await derive(imageId, { attempt: 3, maxAttempts: 3 }).then(() => assert.fail('x'), (e: unknown) => e)
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'failed')
    assert.ok(await env.storage.exists(image.storage_key))
    // a later manual retry can still succeed (failed is not terminal for the data)
    env.services.derive = createThreadDeriver()
    await derive(imageId)
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'uploaded')
  })

  test('a missing original fails for good (and marks the image failed); an unknown or foreign image id is "not found"', async () => {
    const { s, image, imageId } = await stored(fixture('photo.png'))
    await env.storage.delete(image.storage_key)
    const error = await derive(imageId).then(() => assert.fail('x'), (e: unknown) => e)
    assert.ok(error instanceof NonRetryableError)
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'failed')
    for (const [id, ws] of [[randomUUID(), workspaceId], [imageId, randomUUID()]] as const) {
      const e = await derive(id, {}, ws).then(() => assert.fail('x'), (err: unknown) => err)
      assert.ok(e instanceof NonRetryableError)
      assert.equal((e as Error).message, 'image_not_found')
    }
  })
})

describe('the derivation thread', () => {
  const slow = new URL('../test-support/slow-thread.ts', import.meta.url)
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const marker = () => join(mkdtempSync(join(tmpdir(), 'thread-marker-')), 'marker')
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [])

  test('rejects what the codecs cannot decode with ImageRejectedError and reports a missing thread file as a retryable failure', async () => {
    const run = createThreadDeriver()
    await assert.rejects(run(fixture('vector.svg')), (e: unknown) => e instanceof ImageRejectedError && e.reason === 'unsupported_type')
    const missing = createThreadDeriver({ threadUrl: new URL('file:///nonexistent/thread.js') })
    await assert.rejects(missing(fixture('photo.png')), (e: unknown) => e instanceof DeriveInfrastructureError && e.code === 'thread_failed')
  })

  test('derivations run ONE AT A TIME (concurrency 1) even when started together', async () => {
    const run = createThreadDeriver({ threadUrl: slow, threadData: { slowMs: 300 } })
    const start = performance.now()
    await Promise.all([run(new Uint8Array(1)), run(new Uint8Array(1)), run(new Uint8Array(1))])
    const elapsed = performance.now() - start
    assert.ok(elapsed >= 850, `three 300 ms jobs in sequence take at least 900 ms, took ${Math.round(elapsed)}`)
  })

  test('a timeout FORCES the thread to stop: it never reaches the end of its work', async () => {
    const file = marker()
    const run = createThreadDeriver({ threadUrl: slow, threadData: { slowMs: 1500, marker: file }, timeoutMs: 100 })
    await assert.rejects(run(new Uint8Array(1)), (e: unknown) => e instanceof DeriveInfrastructureError && e.code === 'timeout')
    await sleep(1700) // longer than the thread's own work: a thread left running would have finished by now
    assert.deepEqual(lines(file), ['started'])
    await createThreadDeriver({ threadUrl: slow, threadData: { slowMs: 10 } })(new Uint8Array(1)) // and the deriver still works
  })

  test('an abort mid-run forces the stop too; a pre-aborted signal never starts a thread', async () => {
    const file = marker()
    const run = createThreadDeriver({ threadUrl: slow, threadData: { slowMs: 1500, marker: file }, timeoutMs: 10_000 })
    const abort = new AbortController()
    const pending = run(new Uint8Array(1), { signal: abort.signal })
    setTimeout(() => abort.abort(), 100)
    await assert.rejects(pending, (e: unknown) => e instanceof DeriveInfrastructureError && e.code === 'aborted')
    await sleep(1700)
    assert.deepEqual(lines(file), ['started'])
    const never = marker()
    const gate = createThreadDeriver({ threadUrl: slow, threadData: { slowMs: 10, marker: never } })
    await assert.rejects(gate(new Uint8Array(1), { signal: AbortSignal.abort() }), (e: unknown) => e instanceof DeriveInfrastructureError && e.code === 'aborted')
    await sleep(100)
    assert.deepEqual(lines(never), [])
  })

  test('a call queued behind a slow one is abandoned the moment ITS signal aborts (a shutdown is not delayed by the call ahead)', async () => {
    // the first call blocks 700 ms; the second shares the deriver (and so the queue) but would write a marker if its thread ever started
    const run = createThreadDeriver({ threadUrl: slow, threadData: { slowMs: 700 } })
    const ahead = run(new Uint8Array(1))
    const abort = new AbortController()
    const queued = run(new Uint8Array(1), { signal: abort.signal })
    setTimeout(() => abort.abort(), 50)
    const started = performance.now()
    await assert.rejects(queued, (e: unknown) => e instanceof DeriveInfrastructureError && e.code === 'aborted')
    assert.ok(performance.now() - started < 400, `the queued call gave up at once (${Math.round(performance.now() - started)} ms), not after the call ahead`)
    await ahead
    await run(new Uint8Array(1)) // the chain is intact
  })

  test('running out of memory is out_of_memory; an uncaught error in the thread is thread_failed (both retryable infrastructure errors)', async () => {
    const oom = createThreadDeriver({ threadUrl: slow, threadData: { mode: 'oom' }, resourceLimits: { maxOldGenerationSizeMb: 16 } })
    await assert.rejects(oom(new Uint8Array(1)), (e: unknown) => e instanceof DeriveInfrastructureError && e.code === 'out_of_memory')
    const thrower = createThreadDeriver({ threadUrl: slow, threadData: { mode: 'throw' } })
    await assert.rejects(thrower(new Uint8Array(1)), (e: unknown) => e instanceof DeriveInfrastructureError && e.code === 'thread_failed')
  })

  test('the thread gets no copy of the process environment', async () => {
    process.env.C03_SECRET_PROBE = 'leak'
    const probe = new URL('../test-support/env-probe-thread.ts', import.meta.url)
    const result = await createThreadDeriver({ threadUrl: probe })(new Uint8Array(1)).then((r) => r, (e: unknown) => e)
    delete process.env.C03_SECRET_PROBE
    assert.ok(!(result instanceof Error) || !String(result).includes('leak'))
    assert.equal((result as { source: { width: number } }).source.width, 0, 'the probe saw no variable (width 0 = absent)')
  })

  // Deterministic pair: the same measurement sees a 500 ms block in a thread as a tiny gap and a 300 ms synchronous block on the main
  // thread as a big one, so the first assertion cannot pass by accident (a measuring tool that is blind would fail the control).
  const worstGap = async (work: () => Promise<unknown> | void) => {
    let last = performance.now()
    let gap = 0
    const timer = setInterval(() => {
      const now = performance.now()
      gap = Math.max(gap, now - last)
      last = now
    }, 10)
    await work()
    await sleep(40)
    clearInterval(timer)
    return gap
  }
  test('event loop: a 500 ms block inside the thread leaves the loop responsive; the same block on the main thread does not (control)', async () => {
    const threaded = await worstGap(() => createThreadDeriver({ threadUrl: slow, threadData: { slowMs: 500 } })(new Uint8Array(1)))
    assert.ok(threaded < 250, `worst gap with the work in a thread: ${Math.round(threaded)} ms`)
    const busy = await worstGap(() => {
      const end = performance.now() + 300
      while (performance.now() < end);
    })
    assert.ok(busy >= 250, `control: a synchronous 300 ms block registers (${Math.round(busy)} ms)`)
  })

  test('smoke (not gating): a real 12 MP derivation completes in the thread', async () => {
    const result = await createThreadDeriver()(makePng(4000, 3000, 7))
    assert.deepEqual(result.variants.map((v) => v.variant), ['thumb-320', 'web-1600'])
  })
})

describe('derive handler outcomes', { skip: skipDb }, () => {
  const wrap = (over: Partial<import('@marketplace/storage').Storage>) => ({ ...env.storage, put: env.storage.put.bind(env.storage), get: env.storage.get.bind(env.storage), stat: env.storage.stat.bind(env.storage), exists: env.storage.exists.bind(env.storage), delete: env.storage.delete.bind(env.storage), list: env.storage.list.bind(env.storage), ...over })

  test('derivative_differs: an existing derivative with other bytes is never overwritten; the image is failed, the original kept', async () => {
    const { s, image, imageId } = await stored(fixture('photo.png'))
    await env.storage.put(`derivatives/${workspaceId}/${s.productId}/${imageId}/thumb-320.png`, Buffer.from('not the derivative'), { maxBytes: 100 })
    const error = await derive(imageId).then(() => assert.fail('x'), (e: unknown) => e)
    assert.ok(error instanceof NonRetryableError)
    assert.equal((error as Error).message, 'derive_derivative_differs')
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'failed')
    assert.ok(await env.storage.exists(image.storage_key))
  })

  test('original_unreadable: an I/O error reading the original retries, and the LAST attempt marks the image failed', async () => {
    const { s, imageId } = await stored(fixture('photo.png'))
    env.services.storage = wrap({ get: () => Promise.reject(new StorageError('io_error')) })
    const first = await derive(imageId, { attempt: 1, maxAttempts: 2 }).then(() => assert.fail('x'), (e: unknown) => e)
    assert.ok(!(first instanceof NonRetryableError))
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'pending')
    await derive(imageId, { attempt: 2, maxAttempts: 2 }).then(() => assert.fail('x'), (e: unknown) => e)
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'failed')
  })

  test('store_failed: a storage error writing derivatives retries; the last attempt marks the image failed', async () => {
    const { s, imageId } = await stored(fixture('photo.png'))
    env.services.storage = wrap({ put: (key, ...rest) => (key.startsWith('derivatives/') ? Promise.reject(new StorageError('io_error')) : env.storage.put(key, ...rest)) })
    await derive(imageId, { attempt: 1, maxAttempts: 2 }).then(() => assert.fail('x'), (e: unknown) => e)
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'pending')
    await derive(imageId, { attempt: 2, maxAttempts: 2 }).then(() => assert.fail('x'), (e: unknown) => e)
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'failed')
  })

  test('the image is deleted while it is derived: the derivatives THIS attempt created are removed and the job fails image_not_found', async () => {
    const { s, imageId } = await stored(fixture('photo.png'))
    const real = createThreadDeriver()
    env.services.derive = async (bytes, o) => {
      const result = await real(bytes, o)
      await h.owner.query('update telegram_files set product_image_id = null where product_image_id = $1', [imageId])
      await h.owner.query('delete from product_images where id = $1', [imageId])
      return result
    }
    const error = await derive(imageId).then(() => assert.fail('x'), (e: unknown) => e)
    assert.ok(error instanceof NonRetryableError)
    assert.equal((error as Error).message, 'image_not_found')
    assert.equal((await keys()).filter((k) => k.startsWith('derivatives/')).length, 0, 'no orphan derivatives')
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
  })

  test('another run finished the image meanwhile: this run changes nothing and keeps the (identical) derivative files', async () => {
    const { s, imageId } = await stored(fixture('photo.png'))
    const real = createThreadDeriver()
    let marked: unknown
    env.services.derive = async (bytes, o) => {
      const result = await real(bytes, o)
      // a duplicate delivery wins the race: it stores the same files and marks the row uploaded first
      const { storeDerivatives } = await import('@marketplace/storage/derive')
      const winner = await storeDerivatives(env.storage, { workspaceId, productId: s.productId, imageId, derived: result.variants })
      marked = winner.variants
      await h.owner.query(`update product_images set upload_state = 'uploaded', variants = $2::jsonb where id = $1`, [imageId, JSON.stringify(winner.variants)])
      return result
    }
    const ctx = makeContext(h.appDb, env.services)
    await mediaDeriveImage({ workspaceId, imageId }, ctx)
    assert.deepEqual(ctx.lines, ['already derived by another run'])
    assert.ok(marked)
    assert.equal((await keys()).filter((k) => k.startsWith('derivatives/')).length, 2)
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'uploaded')
  })

  test('the failure path never overwrites an uploaded image', async () => {
    const { s, imageId } = await stored(fixture('photo.png'))
    await derive(imageId)
    env.services.derive = () => Promise.reject(new ImageRejectedError('corrupt'))
    // an uploaded image WITHOUT variants is not final, so the handler works on it; its failure path must still not touch an uploaded row
    await h.owner.query(`update product_images set variants = '[]'::jsonb where id = $1`, [imageId])
    await derive(imageId).then(() => assert.fail('x'), () => undefined)
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'uploaded', 'giveUp is guarded by upload_state <> uploaded')
  })
})
