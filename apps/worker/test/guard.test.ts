// Static guards. No database needed.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { enabledTaskNames, TASK_NAMES } from '@marketplace/db'
import { readSettings } from '../src/config.ts'
import { handlers } from '../src/tasks/index.ts'

const root = resolve(import.meta.dirname, '../../..')
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    ['node_modules', 'dist', '.output'].includes(e.name) ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  )
const importsOf = (text: string): string[] =>
  [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1] as string)
// (packages/db/src/schema/auth.ts is the Clerk mirror's table definition in plain drizzle, not an auth library: allowed.)
const FORBIDDEN = /better-auth|@better-auth|@clerk\/|apps\/web|\.\.\/web\/|^@marketplace\/web|^@marketplace\/db\/testing$|packages\/db\/src\/testing/

test('nothing the worker runs imports an auth library, apps/web or the auth module (worker source, vite config, db and domain sources)', () => {
  const dirs = [join(root, 'apps/worker/src'), join(root, 'packages/db/src'), join(root, 'packages/domain/src')]
  const files = [...dirs.flatMap(walk), join(root, 'apps/worker/vite.config.ts')].filter((f) => /\.(ts|tsx|mts|js|mjs)$/.test(f))
  assert.ok(files.length > 30, 'the guard scans something')
  const offenders: string[] = []
  for (const file of files) {
    for (const specifier of importsOf(readFileSync(file, 'utf8'))) {
      if (FORBIDDEN.test(specifier)) offenders.push(`${file.replace(root + '/', '')} -> ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('the worker package does not depend on an auth library or on the web app', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'apps/worker/package.json'), 'utf8')) as Record<string, Record<string, string>>
  const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })
  assert.deepEqual(names.filter((n) => /auth|clerk|@marketplace\/web/.test(n)), [])
  for (const version of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.doesNotMatch(version, /^[\^~]/, 'exact pins only (decision #71)')
  }
})

test('the worker needs no Clerk or app-auth variable and reads none', () => {
  const sources = walk(join(root, 'apps/worker/src')).map((f) => readFileSync(f, 'utf8')).join('\n')
  assert.doesNotMatch(sources, /BETTER_AUTH|CLERK_SECRET_KEY|VITE_CLERK/)
  const settings = readSettings({ DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x' })
  assert.equal(settings.databaseUrl, 'postgres://u:p@127.0.0.1:1/x')
})

test('the handler registry matches the task catalogue exactly (no task without a handler, no handler without a task)', () => {
  assert.deepEqual(Object.keys(handlers).sort(), [...TASK_NAMES].sort())
  for (const handler of Object.values(handlers)) assert.equal(typeof handler, 'function')
})

test('settings are validated: bad numbers are refused by name, defaults are bounded', () => {
  const base = { DATABASE_URL: 'postgres://u:p@h/x' }
  assert.throws(() => readSettings({ ...base, WORKER_CONCURRENCY: '0' }), /WORKER_CONCURRENCY/)
  assert.throws(() => readSettings({ ...base, WORKER_CONCURRENCY: 'abc' }), /WORKER_CONCURRENCY/)
  assert.throws(() => readSettings({ ...base, WORKER_POLL_INTERVAL_MS: '5' }), /WORKER_POLL_INTERVAL_MS/)
  assert.throws(() => readSettings({ ...base, WORKER_SHUTDOWN_TIMEOUT_MS: '999999999' }), /WORKER_SHUTDOWN_TIMEOUT_MS/)
  assert.throws(() => readSettings({ ...base, WORKER_POOL_MAX: '2' }), /WORKER_POOL_MAX/)
  assert.throws(() => readSettings({}), /DATABASE_URL is not set/)
  const d = readSettings(base)
  assert.deepEqual([d.concurrency, d.pollIntervalMs, d.shutdownTimeoutMs, d.poolMax, d.heartbeatIntervalMs], [2, 2000, 20_000, 6, 30_000])
})

test('the production registry has no test aids: they are enabled only by WORKER_ENABLE_TEST_TASKS=1', () => {
  // Feature tasks (media.*, storage.*, ...) are registered in production; of the system.* tasks only the probe is.
  const systemOnly = (names: readonly string[]) => names.filter((name) => name.startsWith('system.'))
  assert.deepEqual(systemOnly(enabledTaskNames({})), ['system.ping'])
  assert.deepEqual(systemOnly(enabledTaskNames({ WORKER_ENABLE_TEST_TASKS: '0' })), ['system.ping'])
  // The EXACT production set: adding a task is a deliberate edit here (nothing is registered by accident).
  assert.deepEqual([...enabledTaskNames({})].sort(), ['account.check_health', 'account.maintenance', 'account.refresh_credential', 'ai.generate_suggestions', 'listing.delist', 'listing.publish', 'listing.reconcile_account', 'listing.reconcile_schedule', 'listing.reconcile_uncertain', 'listing.sync_pending_quantities', 'listing.sync_quantity', 'listing.update', 'media.derive_image', 'media.download_file', 'notifications.send', 'orders.poll_account', 'orders.schedule', 'reports.generate_export', 'reports.run_schedules', 'reports.sweep_exports', 'storage.delete_orphans', 'storage.report_orphans', 'storage.sweep_tmp', 'system.ping', 'telegram.finalise_submission'])
  assert.deepEqual([...enabledTaskNames({ WORKER_ENABLE_TEST_TASKS: '1' })].sort(), [...TASK_NAMES].sort())
})
