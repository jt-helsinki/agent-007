// media.download_file (task C03) on real PostgreSQL (the app role) and a real FilesystemStorage in a temp directory, with the in-memory
// Telegram client. Handlers are called directly with a constructed context so each failure is scripted exactly; the queue path (retry
// with backoff through Graphile, the ledger) is in media-queue.test.ts. Fake Telegram file ids contain the marker FILEID-SECRET: no
// error, log line, ledger row or storage key may contain it (file ids are personal data).
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { attachTelegramImage, imageIdForTelegramFile, NonRetryableError, telegramPhotoCounts, uuidV5 } from '@marketplace/db'
import { StorageError, type Storage } from '@marketplace/storage'
import { mediaDownloadFile } from '../src/tasks/media-download.ts'
import { TelegramFileError } from '../src/telegram/file-client.ts'
import { fileRow, fixture, imageRows, jobsOf, makeContext, makePng, makeServices, seedFile, seedProduct, type Harness, type Seeded } from '../test-support/media.ts'
import { newWorkspace, openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

const SECRET = 'FILEID-SECRET-AgACAgQAAxkBAAIB'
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
  tmp = mkdtempSync(join(tmpdir(), 'media-test-'))
  env = makeServices(tmp)
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

const run = (fileRowId: string, over: Parameters<typeof makeContext>[2] = {}, ws = workspaceId) =>
  mediaDownloadFile({ workspaceId: ws, fileRowId }, makeContext(h.appDb, env.services, over))
const rejects = async (promise: Promise<unknown>, kind: 'permanent' | 'retryable') => {
  const error = await promise.then(() => assert.fail('expected a rejection'), (e: unknown) => e)
  assert.equal(error instanceof NonRetryableError, kind === 'permanent', `${kind}: got ${String(error)}`)
  assert.ok(!String((error as Error).message).includes('FILEID-SECRET'), 'no file id in the error')
  return error as Error
}
const originals = async () => (await env.storage.list()).filter((e) => e.key.startsWith('originals/'))
const setup = async (bytes: Uint8Array = fixture('photo.png'), opts: Parameters<typeof seedProduct>[2] = {}): Promise<{ s: Seeded; fileRowId: string }> => {
  const s = await seedProduct(h.owner, workspaceId, opts)
  const fileRowId = await seedFile(h.owner, s, SECRET)
  env.fake.add(SECRET, bytes)
  return { s, fileRowId }
}

describe('deterministic image id', () => {
  test('uuidV5 matches the RFC 4122 test vector and the image id is a pure function of the file row id', () => {
    assert.equal(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'), '2ed6657d-e927-568b-95e1-2665a8aea6a2' /* python uuid.uuid5(NAMESPACE_DNS, 'www.example.com') */)
    const id = randomUUID()
    assert.equal(imageIdForTelegramFile(id), imageIdForTelegramFile(id))
    assert.notEqual(imageIdForTelegramFile(id), imageIdForTelegramFile(randomUUID()))
    assert.match(imageIdForTelegramFile(id), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('happy path', { skip: skipDb }, () => {
  test('stores the private original, inserts a pending image under the deterministic id, acknowledges the file and queues derivation', async () => {
    const bytes = fixture('photo.png')
    const { s, fileRowId } = await setup(bytes)
    const ctx = makeContext(h.appDb, env.services)
    await mediaDownloadFile({ workspaceId, fileRowId }, ctx)
    const imageId = imageIdForTelegramFile(fileRowId)
    const [image] = await imageRows(h.owner, s.productId)
    assert.equal(image!.id, imageId)
    assert.equal(image!.storage_key, `originals/${workspaceId}/${s.productId}/${imageId}.png`)
    assert.equal(image!.upload_state, 'pending')
    assert.deepEqual(image!.variants, [])
    assert.equal(image!.mime, 'image/png')
    assert.equal(Number(image!.bytes), bytes.length)
    assert.equal(image!.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.equal(image!.is_primary, true)
    // the original on disk is exactly what was downloaded
    const stored = await env.storage.get(image!.storage_key, { verifySha256: image!.sha256 })
    stored.stream.destroy()
    assert.equal(stored.bytes, bytes.length)
    const file = await fileRow(h.owner, fileRowId)
    assert.equal(file!.download_state, 'downloaded')
    assert.equal(file!.product_image_id, imageId)
    assert.equal(file!.last_error, null)
    // derivation is queued in the same transaction, on the one-at-a-time queue, for this image
    const jobs = await jobsOf(h.owner, 'media.derive_image')
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0]!.queue_name, 'media:derive')
    assert.equal(jobs[0]!.entity_id, imageId)
    // content change: version bumped once, audited as worker/telegram
    const product = (await h.owner.query('select version from products where id = $1', [s.productId])).rows[0]
    assert.equal(product.version, 2)
    const audit = (await h.owner.query(`select actor_type, change from audit_logs where target_id = $1 and action = 'product.image.add'`, [s.productId])).rows
    assert.equal(audit.length, 1)
    assert.equal(audit[0].actor_type, 'worker')
    assert.equal(audit[0].change.source, 'telegram')
    for (const line of ctx.lines) assert.ok(!line.includes('FILEID-SECRET'))
  })

  test('photos of one submission get consecutive positions; the first is primary; counts show only durable files', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const fid = `${SECRET}-${i}`
      env.fake.add(fid, makePng(16 + i, 8, i))
      ids.push(await seedFile(h.owner, s, fid))
    }
    const before = await telegramPhotoCounts(h.appDb, workspaceId, s.submissionId)
    assert.deepEqual(before, { total: 3, pending: 3, downloaded: 0, failed: 0, imagesReady: 0, imagesPending: 0, imagesFailed: 0 })
    for (const id of ids) await run(id)
    const rows = await imageRows(h.owner, s.productId)
    assert.deepEqual(rows.map((r) => r.position), [0, 1, 2])
    assert.deepEqual(rows.map((r) => r.is_primary), [true, false, false])
    assert.deepEqual(await telegramPhotoCounts(h.appDb, workspaceId, s.submissionId), { total: 3, pending: 0, downloaded: 3, failed: 0, imagesReady: 0, imagesPending: 3, imagesFailed: 0 })
    const other = randomUUID() // the system has ONE workspace (workspaces_single), so "another workspace" is a different id
    assert.equal((await telegramPhotoCounts(h.appDb, other, s.submissionId)).total, 0, 'counts are workspace scoped')
  })
})

describe('retry, crash and duplicates', { skip: skipDb }, () => {
  test('a transient network failure keeps the file pending, counts the attempt, and the retry succeeds with ONE original', async () => {
    const { s, fileRowId } = await setup()
    env.fake.script.push(new TelegramFileError('network'))
    const error = await rejects(run(fileRowId, { attempt: 1 }), 'retryable')
    assert.equal(error.message, 'telegram download failed: network')
    let file = await fileRow(h.owner, fileRowId)
    assert.equal(file!.download_state, 'pending')
    assert.equal(file!.attempts, 1)
    assert.equal(file!.last_error, 'network')
    assert.equal((await originals()).length, 0)
    await run(fileRowId, { attempt: 2 })
    file = await fileRow(h.owner, fileRowId)
    assert.equal(file!.download_state, 'downloaded')
    assert.equal(file!.last_error, null)
    assert.equal(file!.attempts, 2)
    assert.equal((await originals()).length, 1)
    assert.equal((await imageRows(h.owner, s.productId)).length, 1)
  })

  test('the last attempt of a transient failure marks the file failed (retries_exhausted); a permanent Telegram error fails at once', async () => {
    const { fileRowId } = await setup()
    env.fake.script.push(new TelegramFileError('rate_limited'))
    await rejects(run(fileRowId, { attempt: 8, maxAttempts: 8 }), 'retryable')
    let file = await fileRow(h.owner, fileRowId)
    assert.equal(file!.download_state, 'failed')
    assert.equal(file!.last_error, 'retries_exhausted:rate_limited')
    const second = await setup()
    env.fake.files.delete(SECRET)
    await rejects(run(second.fileRowId, { attempt: 1 }), 'permanent') // not_found is not retryable
    file = await fileRow(h.owner, second.fileRowId)
    assert.equal(file!.download_state, 'failed')
    assert.equal(file!.last_error, 'not_found')
  })

  test('crash between the file write and the row update: the retry adopts the same key and completes; still ONE original, no orphan', async () => {
    const { s, fileRowId } = await setup()
    const real = env.services.storage as Storage
    let crashed = false
    // Simulated crash: the put finished (the file is durable) and the process "dies" before the database transaction.
    const crashing: Storage = {
      put: async (...args) => {
        const result = await real.put(...args)
        if (!crashed) {
          crashed = true
          throw new StorageError('io_error')
        }
        return result
      },
      get: (...a) => real.get(...a), stat: (k) => real.stat(k), exists: (k) => real.exists(k), delete: (k) => real.delete(k), list: () => real.list(),
    }
    env.services.storage = crashing
    await rejects(run(fileRowId, { attempt: 1 }), 'retryable')
    assert.equal((await originals()).length, 1, 'the file is there')
    assert.equal((await imageRows(h.owner, s.productId)).length, 0, 'but no row, and no acknowledgement')
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'pending')
    await run(fileRowId, { attempt: 2 })
    assert.equal((await originals()).length, 1, 'the retry reused the deterministic key: no second original')
    const [image] = await imageRows(h.owner, s.productId)
    assert.equal(image!.storage_key, (await originals())[0]!.key)
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'downloaded')
  })

  test('duplicate delivery of a finished job downloads nothing and changes nothing', async () => {
    const { s, fileRowId } = await setup()
    await run(fileRowId)
    const versionBefore = (await fileRow(h.owner, fileRowId))!.version
    const ctx = makeContext(h.appDb, env.services)
    await mediaDownloadFile({ workspaceId, fileRowId }, ctx)
    assert.equal(env.fake.calls, 1, 'Telegram was asked once')
    assert.deepEqual(ctx.lines, ['already downloaded'])
    assert.equal((await imageRows(h.owner, s.productId)).length, 1)
    assert.equal((await fileRow(h.owner, fileRowId))!.version, versionBefore)
    assert.equal((await jobsOf(h.owner, 'media.derive_image')).length, 1)
  })

  test('concurrent jobs for the same file make one original, one image row, one derive job and one version bump', async () => {
    const { s, fileRowId } = await setup()
    const results = await Promise.allSettled([run(fileRowId), run(fileRowId), run(fileRowId)])
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled'])
    assert.equal((await originals()).length, 1)
    assert.equal((await imageRows(h.owner, s.productId)).length, 1)
    assert.equal((await jobsOf(h.owner, 'media.derive_image')).length, 1)
    assert.equal((await h.owner.query('select version from products where id = $1', [s.productId])).rows[0].version, 2)
  })

  test('concurrent jobs for DIFFERENT files of one product get distinct positions and exactly one primary', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      env.fake.add(`${SECRET}-${i}`, makePng(16, 8 + i, i))
      ids.push(await seedFile(h.owner, s, `${SECRET}-${i}`))
    }
    await Promise.all(ids.map((id) => run(id)))
    const rows = await imageRows(h.owner, s.productId)
    assert.deepEqual(rows.map((r) => r.position).sort(), [0, 1, 2, 3])
    assert.equal(rows.filter((r) => r.is_primary).length, 1)
  })
})

describe('limits and validation (permanent failures)', { skip: skipDb }, () => {
  const refusedWith = async (bytes: Uint8Array | null, code: string, extra: Parameters<typeof env.fake.add>[2] = {}) => {
    const { s, fileRowId } = await setup(bytes ?? new Uint8Array(1))
    if (bytes) env.fake.add(SECRET, bytes, extra)
    const error = await rejects(run(fileRowId), 'permanent')
    const file = await fileRow(h.owner, fileRowId)
    assert.equal(file!.download_state, 'failed')
    assert.equal(file!.last_error, code)
    assert.equal(file!.product_image_id, null)
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    assert.equal((await env.storage.list()).length, 0, 'nothing was stored')
    return error
  }

  test('a declared size above the cap is refused before a single byte is read', async () => {
    let chunks = 0
    await refusedWith(Buffer.alloc(1024), 'too_large', { declaredSize: 26 * 1024 * 1024, onChunk: () => void chunks++ })
    assert.equal(chunks, 0)
  })

  test('the cap is enforced WHILE streaming when the declared size is missing or lies, and the stream is not read to the end', async () => {
    for (const declaredSize of [null, 1000]) {
      let chunks = 0
      const big = Buffer.alloc(60 * 1024 * 1024)
      big.set(fixture('photo.png'))
      await refusedWith(big, 'too_large', { declaredSize, chunkSize: 1024 * 1024, onChunk: () => void chunks++ })
      assert.ok(chunks <= 27, `stopped early: read ${chunks} of 60 chunks`)
      await h.reset()
      workspaceId = await newWorkspace(h.owner)
    }
  })

  test('a decompression bomb (header claims 3.6 billion pixels), SVG, animated WebP, plain text and an empty file are refused for good', async () => {
    await refusedWith(fixture('bomb.png'), 'dimensions_too_large')
    for (const [bytes, code] of [
      [fixture('vector.svg'), 'unsupported_type'],
      [fixture('animated.webp'), 'unsupported_type'],
      [Buffer.from('GIF89a plain text pretending to be a photo'), 'unsupported_type'],
      [Buffer.alloc(0), 'empty'],
    ] as const) {
      await h.reset()
      workspaceId = await newWorkspace(h.owner)
      await refusedWith(bytes, code)
    }
  })

  test('a truncated image is refused', async () => {
    const png = fixture('photo.png')
    await refusedWith(png.subarray(0, png.length - 20), 'truncated')
  })

  test('a Telegram size cap error classified permanent by the client fails without retry', async () => {
    const { fileRowId } = await setup()
    env.fake.script.push(new TelegramFileError('too_large'))
    await rejects(run(fileRowId), 'permanent')
    assert.equal((await fileRow(h.owner, fileRowId))!.last_error, 'too_large')
  })
})

describe('isolation, late arrival and rollback', { skip: skipDb }, () => {
  test('another workspace cannot reach a file row: not found, no download, no write', async () => {
    const { s, fileRowId } = await setup()
    const other = randomUUID()
    await rejects(run(fileRowId, {}, other), 'permanent')
    assert.equal(env.fake.calls, 0)
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'pending')
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    await rejects(run(randomUUID()), 'permanent')
  })

  test('no product yet (submission not finalised): retryable, the file stays pending, nothing is downloaded', async () => {
    const { fileRowId } = await setup(fixture('photo.png'), { withProduct: false })
    const error = await rejects(run(fileRowId), 'retryable')
    assert.equal(error.message, 'media download failed: internal')
    assert.equal(env.fake.calls, 0)
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'pending')
  })

  test('late image: attaches to a draft product that already has images (last position, not primary, version bumped)', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    env.fake.add('a', makePng(16, 8, 1)).add('b', makePng(16, 8, 2))
    const first = await seedFile(h.owner, s, 'a')
    await run(first)
    await h.owner.query(`update telegram_submissions set state = 'product_created' where id = $1`, [s.submissionId])
    const late = await seedFile(h.owner, s, 'b')
    await run(late)
    const rows = await imageRows(h.owner, s.productId)
    assert.deepEqual(rows.map((r) => [r.position, r.is_primary]), [[0, true], [1, false]])
    const audit = (await h.owner.query(`select change from audit_logs where target_id = $1 and action = 'product.image.add' order by occurred_at`, [s.productId])).rows
    assert.deepEqual(audit.map((a) => a.change.late), [false, true])
  })

  test('late image: a LISTED, approved, SOLD or archived product is NOT changed; the file row says why; nothing is downloaded', async () => {
    const cases: Array<[Parameters<typeof seedProduct>[2], string]> = [
      [{ status: 'LISTED' }, 'late_needs_confirmation'],
      [{ reviewStatus: 'approved' }, 'late_needs_confirmation'],
      [{ status: 'SOLD' }, 'product_closed'],
      [{ archived: true }, 'product_closed'],
    ]
    for (const [opts, code] of cases) {
      const { s, fileRowId } = await setup(fixture('photo.png'), opts)
      const callsBefore = env.fake.calls
      await rejects(run(fileRowId), 'permanent')
      assert.equal(env.fake.calls, callsBefore, `${code}: no download`)
      const file = await fileRow(h.owner, fileRowId)
      assert.equal(file!.download_state, 'failed')
      assert.equal(file!.last_error, code)
      assert.equal((await imageRows(h.owner, s.productId)).length, 0)
      assert.equal((await h.owner.query('select version from products where id = $1', [s.productId])).rows[0].version, 1, 'product untouched')
    }
  })

  test('the product becomes approved while the file downloads: the attach step refuses, the file is NOT acknowledged, the original stays for a later decision', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const fileRowId = await seedFile(h.owner, s, SECRET)
    env.fake.add(SECRET, fixture('photo.png'), { onChunk: async () => void (await h.owner.query(`update products set review_status = 'approved' where id = $1`, [s.productId])) })
    await rejects(run(fileRowId), 'permanent')
    const file = await fileRow(h.owner, fileRowId)
    assert.equal(file!.download_state, 'failed')
    assert.equal(file!.last_error, 'late_needs_confirmation')
    assert.equal(file!.product_image_id, null)
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    assert.equal((await originals()).length, 1, 'kept (never deleted automatically); reported by the orphan report if it stays unreferenced')
  })

  test('a product at the image limit refuses another photo for good', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    for (let i = 0; i < 24; i++) {
      await h.owner.query(`insert into product_images (id, workspace_id, product_id, storage_key, sha256, mime, bytes, position, upload_state) values ($1, $2, $3, $4, $5, 'image/png', 10, $6, 'uploaded')`, [
        randomUUID(), workspaceId, s.productId, `originals/${workspaceId}/${s.productId}/${randomUUID()}.png`, 'a'.repeat(64), i,
      ])
    }
    const fileRowId = await seedFile(h.owner, s, SECRET)
    env.fake.add(SECRET, fixture('photo.png'))
    await rejects(run(fileRowId), 'permanent')
    assert.equal((await fileRow(h.owner, fileRowId))!.last_error, 'too_many_images')
  })

  test('rollback: when the derive job cannot be enqueued, the image row, the link, the version bump and the audit event are all rolled back', async () => {
    const { s, fileRowId } = await setup()
    await assert.rejects(
      attachTelegramImage(h.appDb, {
        workspaceId, fileRowId, storageKey: `originals/${workspaceId}/${s.productId}/${imageIdForTelegramFile(fileRowId)}.png`, sha256: 'b'.repeat(64), mime: 'image/png', bytes: 5, attempt: 1,
        deriveJob: { queueName: 'bad queue name!' },
      }),
    )
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    const file = await fileRow(h.owner, fileRowId)
    assert.equal(file!.download_state, 'pending')
    assert.equal(file!.product_image_id, null)
    assert.equal((await h.owner.query('select version from products where id = $1', [s.productId])).rows[0].version, 1)
    assert.equal((await h.owner.query(`select count(*)::int as n from audit_logs where action = 'product.image.add'`)).rows[0].n, 0)
    assert.equal((await jobsOf(h.owner, 'media.derive_image')).length, 0)
  })

  test('acknowledge only persisted state: whenever a file row says downloaded, its image row exists and the original file is on disk', async () => {
    const { s, fileRowId } = await setup()
    await run(fileRowId)
    const file = await fileRow(h.owner, fileRowId)
    assert.equal(file!.download_state, 'downloaded')
    const [image] = await imageRows(h.owner, s.productId)
    assert.equal(image!.id, file!.product_image_id)
    assert.ok(await env.storage.exists(image!.storage_key))
  })
})

describe('held-back notification is never lost (one transaction with the failed state; repaired on redelivery)', { skip: skipDb }, () => {
  const heldNotifications = async () => (await h.owner.query(`select dedup_key, params from notifications where kind = 'late_needs_confirmation'`)).rows as Array<{ dedup_key: string; params: Record<string, string> }>

  test('an enqueue that throws leaves the file pending and the job retryable; the redelivery writes the failure and EXACTLY ONE notification', async () => {
    const { s, fileRowId } = await setup(fixture('photo.png'), { reviewStatus: 'approved' })
    const failing = { ...env.services, notifyHeldBack: async () => { throw new Error('enqueue down') } }
    const error = await mediaDownloadFile({ workspaceId, fileRowId }, makeContext(h.appDb, failing)).then(() => assert.fail('expected a rejection'), (e: unknown) => e)
    assert.ok(!(error instanceof NonRetryableError), 'retryable, so the queue redelivers')
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'pending', 'the failure write rolled back with the notification')
    assert.deepEqual(await heldNotifications(), [])
    await rejects(run(fileRowId), 'permanent')
    assert.equal((await fileRow(h.owner, fileRowId))!.last_error, 'late_needs_confirmation')
    assert.deepEqual((await heldNotifications()).map((n) => n.dedup_key), [`late_needs_confirmation:${s.submissionId}`])
    await run(fileRowId) // a further redelivery of the failed file
    assert.equal((await heldNotifications()).length, 1)
  })

  test('a file already failed as held back, whose notification was never written, gets it on redelivery (idempotent)', async () => {
    for (const code of ['late_needs_confirmation', 'product_closed']) {
      await h.reset()
      workspaceId = await newWorkspace(h.owner)
      const { s, fileRowId } = await setup(fixture('photo.png'))
      await h.owner.query(`update telegram_files set download_state = 'failed', last_error = $2 where id = $1`, [fileRowId, code])
      await run(fileRowId)
      await run(fileRowId)
      assert.deepEqual((await heldNotifications()).map((n) => n.dedup_key), [`late_needs_confirmation:${s.submissionId}`], code)
    }
  })

  test('product_closed (archived) notifies too; a cancelled submission does not', async () => {
    const closed = await setup(fixture('photo.png'), { archived: true })
    await rejects(run(closed.fileRowId), 'permanent')
    assert.equal((await fileRow(h.owner, closed.fileRowId))!.last_error, 'product_closed')
    assert.equal((await heldNotifications()).length, 1)
    await h.reset()
    workspaceId = await newWorkspace(h.owner)
    const cancelled = await setup()
    await h.owner.query(`update telegram_submissions set state = 'discarded' where id = $1`, [cancelled.s.submissionId])
    await rejects(run(cancelled.fileRowId), 'permanent')
    assert.equal((await fileRow(h.owner, cancelled.fileRowId))!.last_error, 'submission_cancelled')
    assert.deepEqual(await heldNotifications(), [])
  })
})
