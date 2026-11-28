import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { openDb } from './helpers.ts'

// A committed snapshot of Graphile Worker's schema (function names and argument lists, tables and columns, RLS flags) PER graphile-worker
// version. An upgrade changes the version, so this test fails until the new schema is reviewed (does ensureAppRole still cover it? do
// the privilege tests still describe it?) and the snapshot regenerated: `UPDATE_GRAPHILE_SNAPSHOT=1 pnpm --filter @marketplace/db test graphile-schema`.

const owner = openDb()
afterAll(() => owner.close())
const snapshotFile = join(dirname(fileURLToPath(import.meta.url)), 'graphile-schema.snapshot.json')

function installedVersion(): string {
  const entry = fileURLToPath(import.meta.resolve('graphile-worker')) // .../graphile-worker/dist/index.js
  return JSON.parse(readFileSync(join(dirname(entry), '..', 'package.json'), 'utf8')).version as string
}

async function describeSchema(): Promise<string[]> {
  const q = async (sql: string) => (await owner.pool.query(sql)).rows.map((r) => String(r.line))
  return [
    ...(await q(`select 'function ' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as line from pg_proc p where p.pronamespace = 'graphile_worker'::regnamespace`)),
    ...(await q(`select 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) as line
      from pg_attribute a join pg_class c on c.oid = a.attrelid
      where c.relnamespace = 'graphile_worker'::regnamespace and c.relkind in ('r', 'v') and a.attnum > 0 and not a.attisdropped`)),
    ...(await q(`select 'relation ' || c.relname || ' kind=' || c.relkind::text || ' rls=' || c.relrowsecurity as line from pg_class c
      where c.relnamespace = 'graphile_worker'::regnamespace and c.relkind in ('r', 'v')`)),
    ...(await q(`select 'migration ' || id as line from graphile_worker.migrations`)),
  ].sort()
}

describe('graphile_worker schema snapshot', () => {
  it('matches the committed snapshot for the installed graphile-worker version', async () => {
    const version = installedVersion()
    const actual = await describeSchema()
    const snapshots = JSON.parse(readFileSync(snapshotFile, 'utf8')) as Record<string, string[]>
    if (process.env.UPDATE_GRAPHILE_SNAPSHOT === '1') {
      snapshots[version] = actual
      writeFileSync(snapshotFile, `${JSON.stringify(snapshots, null, 1)}\n`)
    }
    const expected = JSON.parse(readFileSync(snapshotFile, 'utf8'))[version] as string[] | undefined
    expect(expected, `no snapshot for graphile-worker ${version}: review the new schema, then regenerate`).toBeDefined()
    expect(actual).toEqual(expected)
  })
})
