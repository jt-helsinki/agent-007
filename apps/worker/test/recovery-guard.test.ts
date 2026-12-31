// H03 structural guard: the only code that may write to a marketplace is the two worker handlers, and each must ask the recovery hold first (twice: after the
// claim and right before the write). A new write path (a price sync, an "end all" job, a web call) fails here until it is reviewed and either routed through
// `holdIfRecovery` or listed. No database needed.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '../../..')
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (['node_modules', 'dist', '.output'].includes(e.name) ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
const sources = (dir: string) => walk(join(root, dir)).filter((f) => /\.(ts|tsx|mts)$/.test(f))
/** A `callOperation(adapter, <a write operation>, ...)` call: the operation named by its literal or by the quantity constant. */
const WRITE_CALL = /callOperation\(\s*[^,]+,\s*(?:['"]listing\.(?:create|update|end|relist|set_price|set_quantity)['"]|QUANTITY_ADAPTER_OPERATION)/g
const ALLOWED = ['apps/worker/src/listings/execute.ts', 'apps/worker/src/listings/quantity.ts']

test('only the two listing handlers call a write operation, and in the web app none does', () => {
  const found = [...sources('apps/worker/src'), ...sources('apps/web/src')]
    .filter((f) => readFileSync(f, 'utf8').match(WRITE_CALL))
    .map((f) => f.replace(root + '/', ''))
  assert.deepEqual(found.sort(), ALLOWED)
})

test('each of them asks holdIfRecovery twice, the last time before the write is marked started', () => {
  for (const file of ALLOWED) {
    const text = readFileSync(join(root, file), 'utf8')
    const holds = [...text.matchAll(/holdIfRecovery\(/g)].map((m) => m.index!)
    assert.ok(holds.length >= 2, `${file}: holdIfRecovery is called at least twice`)
    const started = text.indexOf('markWriteStarted(db')
    const firstWrite = text.search(WRITE_CALL)
    assert.ok(started > 0 && firstWrite > 0, `${file}: the write and its start marker are found`)
    assert.ok(holds[holds.length - 1]! < started, `${file}: the last hold comes before markWriteStarted`)
    assert.ok(started < firstWrite || file.endsWith('execute.ts'), `${file}: sanity of the order`)
  }
})
