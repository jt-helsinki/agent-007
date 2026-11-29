// Graphile behaviour of the hourly re-enqueue (the unconfigured Telegram client): the RUNNING media.download_file job enqueues its own
// next run, with the same jobKey, from inside the handler. Verified here against the real queue (not just documented): the running job
// leaves ONE future job behind, nothing is lost, and the job does not run twice.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { enqueueDownload } from '@marketplace/db'
import { readSettings } from '../src/config.ts'
import { handlers } from '../src/tasks/index.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { unconfiguredTelegramFileClient } from '../src/telegram/file-client.ts'
import { appUrl, newWorkspace, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'
import { makeServices, seedFile, seedProduct } from '../test-support/media.ts'

let h: Handles
let workspaceId: string
let dir: string
let running: RunningWorker | undefined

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
  dir = mkdtempSync(join(tmpdir(), 'reenqueue-'))
})
afterEach(async () => {
  await running?.stop()
  running = undefined
  rmSync(dir, { recursive: true, force: true })
})

describe('the hourly re-enqueue of media.download_file from inside the running job', { skip: skipDb }, () => {
  test('the running job schedules the next run under the same jobKey: exactly one future job, none lost, no second run', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const fileRowId = await seedFile(h.owner, s, 'FILEID-1')
    let runs = 0
    const env = makeServices(join(dir, 'storage'), { telegramFiles: unconfiguredTelegramFileClient })
    const settings = readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '2', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0' })
    running = await startWorker({
      settings, version: 'test', services: env.services, log: () => undefined,
      handlers: { ...handlers, 'media.download_file': async (payload, context) => { runs++; await handlers['media.download_file'](payload, context) } },
    })
    await h.appDb.transaction((tx) => enqueueDownload(tx, { workspaceId, fileRowId }))
    await until('the first run to finish', async () => (await h.owner.query(`select count(*)::int as n from job_records where job_type = 'media.download_file' and status = 'succeeded'`)).rows[0].n === 1 || undefined)
    const future = async () =>
      (await h.owner.query(
        `select j.key, j.run_at > now() + interval '50 minutes' as far, j.attempts, j.locked_at from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'media.download_file'`,
      )).rows as Array<{ key: string | null; far: boolean; attempts: number; locked_at: Date | null }>
    const jobs = await future()
    assert.equal(jobs.length, 1, 'exactly one job is left: the next run')
    assert.deepEqual({ far: jobs[0]!.far, attempts: jobs[0]!.attempts, locked: jobs[0]!.locked_at }, { far: true, attempts: 0, locked: null })
    assert.equal(jobs[0]!.key, `media.download_file:${fileRowId}`, 'the same jobKey')
    const ledger = (await h.owner.query(`select status from job_records where job_type = 'media.download_file' order by created_at`)).rows.map((r) => r.status)
    assert.deepEqual(ledger, ['succeeded', 'queued'], 'the first run is recorded, the next is queued: none lost')
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal(runs, 1, 'the job did not run twice')
    assert.equal((await future()).length, 1)
    const file = (await h.owner.query('select download_state, attempts from telegram_files where id = $1', [fileRowId])).rows[0]
    assert.deepEqual({ ...file }, { download_state: 'pending', attempts: 0 }, 'the file row is untouched: no attempt burned')
  })
})
