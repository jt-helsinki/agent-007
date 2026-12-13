// Task S06: at-least-once delivery for EVERY task of the catalogue. Each handler is run twice in a row with the same payload (what a redelivery after a crash does)
// against a world with connected accounts; the second run must end the same way as the first (resolve, or the same failure) and change nothing: the same rows in the
// business tables and the same set of queued jobs. A task added to the catalogue without an entry here fails the first test. Tasks with real side effects have their own
// crash and replay tests (reliability-sync.test.ts, delist-quantity, orders, media, notifications, telegram).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { enabledTaskNames, TASKS, type TaskName } from '@marketplace/db'
import { handlers } from '../src/tasks/index.ts'
import { resetStaleSyncWarmupForTests } from '../src/reliability/stale-sync.ts'
import { openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'
import { makeContext } from '../test-support/media.ts'
import { createWorld, type World } from '../test-support/reliability.ts'

let h: Handles
let w: World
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
  w = await createWorld(h)
  resetStaleSyncWarmupForTests(0)
})

const TABLES = [
  'inventory_movements', 'customer_orders', 'order_lines', 'incoming_events', 'operation_intents', 'notifications', 'audit_logs', 'product_images', 'telegram_files', 'telegram_submissions',
  'reconciliation_differences', 'marketplace_credentials', 'ai_generations', 'products', 'listings',
]

/** The payload each task is redelivered with (ids that exist where the task needs them, random ones where "not found" is the honest answer). */
function payloadFor(task: TaskName, accountId: string): Record<string, unknown> {
  const ws = w.workspaceId
  switch (task) {
    case 'telegram.finalise_submission': return { workspaceId: ws, submissionId: randomUUID() }
    case 'media.download_file': return { workspaceId: ws, fileRowId: randomUUID() }
    case 'media.derive_image': return { workspaceId: ws, imageId: randomUUID() }
    case 'storage.report_orphans': return { olderThanMs: 3_600_000 }
    case 'storage.delete_orphans': return { olderThanMs: 3_600_000 }
    case 'notifications.send': return { workspaceId: ws, notificationId: randomUUID() }
    case 'ai.generate_suggestions': return { workspaceId: ws, productId: randomUUID() }
    case 'listing.publish': case 'listing.update': case 'listing.delist': case 'listing.sync_quantity': return { workspaceId: ws, intentId: randomUUID() }
    case 'account.refresh_credential': case 'account.check_health': case 'orders.poll_account': case 'listing.reconcile_account': return { workspaceId: ws, accountId }
    default: return {}
  }
}

async function snapshot(): Promise<string> {
  const counts: Record<string, number> = {}
  for (const table of TABLES) counts[table] = await w.count(table)
  const jobs = (await h.owner.query(`select task_identifier, key, queue_name, priority from graphile_worker.jobs order by task_identifier, key nulls first, queue_name nulls first`)).rows
  const ledger = (await h.owner.query(`select job_type, count(*)::int as n from job_records group by job_type order by job_type`)).rows
  return JSON.stringify({ counts, jobs, ledger })
}

describe('every catalogue task survives a redelivery', { skip: skipDb }, () => {
  test('every catalogue task has a handler, so every task is exercised below', () => {
    const covered = new Set<string>(Object.keys(handlers))
    assert.deepEqual([...covered].sort(), Object.keys(TASKS).sort(), 'every catalogue task has a handler')
  })

  for (const task of enabledTaskNames({ WORKER_ENABLE_TEST_TASKS: '' })) {
    test(`${task}: the second delivery ends the same way and changes nothing`, async () => {
      const accountId = await w.connected()
      const seeded = await w.liveProduct(2, accountId)
      w.seed({ listing: seeded.remoteId })
      const run = async (): Promise<string> => {
        const ctx = makeContext(w.db(), w.services(), { attempt: 1, maxAttempts: TASKS[task].maxAttempts })
        try {
          await (handlers[task] as (p: unknown, c: unknown) => Promise<void>)(payloadFor(task, accountId), ctx)
          return 'resolved'
        } catch (error) {
          // the failure class and its fixed message, never a stack or an id
          return `${(error as Error).name}: ${String((error as Error).message).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>').slice(0, 120)}`
        }
      }
      const first = await run()
      const afterFirst = await snapshot()
      const second = await run()
      const afterSecond = await snapshot()
      assert.equal(second, first, `${task}: the redelivery must end like the first delivery`)
      assert.equal(afterSecond, afterFirst, `${task}: the redelivery must not add or change anything`)
    })
  }
})
