import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getTableName, is } from 'drizzle-orm'
import { PgTable } from 'drizzle-orm/pg-core'
import { afterAll, describe, expect, it } from 'vitest'
import { schema } from '../src/index.ts'
import { expectDbError, newUser, newWorkspace, openDb, PG, resetTables } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)

const NOT_BUSINESS = ['user', 'session', 'account', 'verification', 'workspaces']
const schemaTables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable)).map((t) => getTableName(t))
const businessTables = schemaTables.filter((t) => !NOT_BUSINESS.includes(t)).sort()
const columns = async () => (await pool.query(`select table_name, column_name, data_type, column_default, is_nullable, udt_name from information_schema.columns where table_schema = 'public'`)).rows

describe('database conventions (catalog)', () => {
  it('has exactly the tables the Drizzle schema declares (and every architecture table)', async () => {
    const { rows } = await pool.query(`select tablename from pg_tables where schemaname = 'public' order by tablename`)
    expect(rows.map((r) => String(r.tablename))).toEqual([...schemaTables].sort())
    for (const t of ['workspaces', 'memberships', 'products', 'product_images', 'ai_generations', 'marketplace_accounts', 'listings', 'listing_revisions',
      'listing_external_refs', 'customer_orders', 'order_lines', 'order_conflicts', 'inventory_movements', 'financial_entries', 'category_mappings',
      'shipping_profiles', 'telegram_submissions', 'telegram_messages', 'telegram_files', 'incoming_events', 'sync_cursors', 'operation_intents',
      'job_records', 'outbox', 'report_definitions', 'report_runs', 'audit_logs', 'notifications', 'settings']) expect(schemaTables).toContain(t)
  })
  it('gives every business table a uuid key, a workspace foreign key and timestamptz created_at (and updated_at unless append-only)', async () => {
    const cols = await columns()
    const appendOnly = new Set(['inventory_movements', 'audit_logs', 'job_retry_events'])
    const fks = (await pool.query(`select conrelid::regclass::text as t, a.attname from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
      where c.contype = 'f' and c.confrelid = 'workspaces'::regclass`)).rows
    for (const table of businessTables) {
      const col = (name: string) => cols.find((c) => c.table_name === table && c.column_name === name)
      expect(col('id'), `${table}.id`).toMatchObject({ udt_name: 'uuid', column_default: expect.stringContaining('gen_random_uuid') })
      expect(col('workspace_id'), `${table}.workspace_id`).toMatchObject({ udt_name: 'uuid', is_nullable: 'NO' })
      expect(fks.some((f) => f.t === table && f.attname === 'workspace_id'), `${table} workspace FK`).toBe(true)
      expect(col('created_at'), `${table}.created_at`).toMatchObject({ data_type: 'timestamp with time zone', is_nullable: 'NO' })
      if (!appendOnly.has(table)) expect(col('updated_at'), `${table}.updated_at`).toMatchObject({ data_type: 'timestamp with time zone', is_nullable: 'NO' })
    }
  })
  it('gives every editable record an integer version that starts at 1 and cannot drop below 1', async () => {
    const cols = (await columns()).filter((c) => c.column_name === 'version')
    for (const c of cols) {
      expect(c, `${c.table_name}.version`).toMatchObject({ data_type: 'integer', column_default: '1', is_nullable: 'NO' })
      const check = await pool.query(`select 1 from pg_constraint where conrelid = $1::regclass and contype = 'c' and pg_get_constraintdef(oid) ~ '\\(version >= 1\\)'`, [c.table_name])
      expect(check.rowCount, `${c.table_name} version check`).toBe(1)
    }
  })
  it('uses bigint minor units (or micros) with a currency for money, integers for quantities and no floating point or numeric', async () => {
    const cols = await columns()
    const mine = cols.filter((c) => businessTables.includes(String(c.table_name)) || c.table_name === 'workspaces')
    expect(mine.filter((c) => ['real', 'double precision', 'numeric', 'money'].includes(String(c.data_type)))).toEqual([])
    const money = mine.filter((c) => /_(minor|micros)$/.test(String(c.column_name)))
    expect(money.length).toBeGreaterThanOrEqual(8)
    for (const c of money) {
      expect(c.data_type, `${c.table_name}.${c.column_name}`).toBe('bigint')
      const prefix = String(c.column_name).replace(/_(minor|micros)$/, '')
      const currencyName = mine.some((m) => m.table_name === c.table_name && m.column_name === `${prefix}_currency`) ? `${prefix}_currency` : 'currency'
      const pair = mine.find((m) => m.table_name === c.table_name && m.column_name === currencyName)
      expect(pair, `${c.table_name}.${c.column_name} has a currency column`).toMatchObject({ udt_name: 'bpchar' })
    }
    for (const q of mine.filter((c) => /(quantity|on_hand|reserved|_delta)$/.test(String(c.column_name)))) {
      expect(q.data_type, `${q.table_name}.${q.column_name}`).toBe('integer')
    }
  })
  it('creates the indexes the architecture names (workspace/status, SKU, listing/account state, external refs, order date, jobs, event dedup)', async () => {
    const { rows } = await pool.query(`select indexname from pg_indexes where schemaname = 'public'`)
    const have = new Set(rows.map((r) => String(r.indexname)))
    for (const name of [
      'products_workspace_status_idx', 'products_workspace_sku_unique', 'products_workspace_created_idx', 'products_active_workspace_created_idx',
      'listings_workspace_state_idx', 'listings_account_state_idx', 'listing_external_refs_account_type_reference_unique',
      'customer_orders_workspace_date_idx', 'customer_orders_account_date_idx', 'job_records_status_priority_idx', 'job_records_entity_idx',
      'incoming_events_dedup_unique', 'incoming_events_workspace_status_idx', 'inventory_movements_idempotency_unique', 'inventory_movements_workspace_created_idx',
      'inventory_movements_incoming_event_idx', 'financial_entries_order_line_idx', 'customer_orders_account_external_unique', 'order_lines_order_external_unique',
      'listings_product_account_unique',
    ]) expect(have.has(name), name).toBe(true)
  })
  it('uses ON DELETE RESTRICT (confdeltype r) for every foreign key except the Better Auth cascades', async () => {
    const { rows } = await pool.query(`select conrelid::regclass::text as tbl, conname, confdeltype from pg_constraint where contype = 'f' and connamespace = 'public'::regnamespace`)
    expect(rows.length).toBeGreaterThan(60)
    const wrong = rows.filter((r) => r.confdeltype !== 'r' && !['session', 'account'].includes(String(r.tbl)))
    expect(wrong).toEqual([])
    expect(rows.filter((r) => ['session', 'account'].includes(String(r.tbl))).every((r) => r.confdeltype === 'c')).toBe(true)
  })
})

describe('one workspace (decision #11)', () => {
  it('refuses a second workspace row; several users are allowed since Clerk (decision #158)', async () => {
    await resetTables(pool)
    await newWorkspace(db)
    await expectDbError(newWorkspace(db), { code: PG.unique, constraint: 'workspaces_single' })
    await resetTables(pool)
    await newUser(db)
    await expect(newUser(db)).resolves.toBeTruthy() // user_single_owner was dropped by migration 0023
    await resetTables(pool)
  })
})

describe('triggers (catalog)', () => {
  it('names only columns that exist in the arguments of every immutable-column and set-once trigger', async () => {
    const { rows } = await pool.query(`select c.relname as tbl, t.tgname, encode(t.tgargs, 'escape') as args
      from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
      where not t.tgisinternal and c.relnamespace = 'public'::regnamespace and p.proname in ('reject_immutable_column_change', 'reject_set_once_column_change')`)
    expect(rows.map((r) => r.tgname).sort()).toEqual(['listing_revisions_guard', 'listing_revisions_set_once', 'product_images_guard'])
    const cols = await columns()
    for (const r of rows) {
      const names = String(r.args).split('\\000').filter(Boolean)
      expect(names.length).toBeGreaterThan(0)
      for (const n of names) expect(cols.some((c) => c.table_name === r.tbl && c.column_name === n), `${r.tgname}: ${r.tbl}.${n} must exist`).toBe(true)
    }
  })
  it('has a set_updated_at trigger on every public table that has an updated_at column (and no other)', async () => {
    const withColumn = (await columns()).filter((c) => c.column_name === 'updated_at').map((c) => String(c.table_name)).sort()
    const { rows } = await pool.query(`select c.relname as tbl from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
      where not t.tgisinternal and p.proname = 'set_updated_at' and c.relnamespace = 'public'::regnamespace`)
    expect(rows.map((r) => String(r.tbl)).sort()).toEqual(withColumn)
    expect(withColumn.length).toBeGreaterThan(30)
  })
  it('has no version-increment trigger (versions are bumped by version-checked UPDATEs)', async () => {
    const { rows } = await pool.query(`select p.proname from pg_trigger t join pg_proc p on p.oid = t.tgfoid where not t.tgisinternal`)
    expect(new Set(rows.map((r) => r.proname))).toEqual(new Set(['reject_row_mutation', 'reject_immutable_column_change', 'reject_set_once_column_change', 'set_updated_at', 'products_stock_guard']))
  })
})

describe('every constraint, index and trigger is covered', () => {
  const read = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? read(join(dir, e.name)) : [join(dir, e.name)]))
  it('appears by name in a test source, or matches an entry of test/constraint-allowlist.txt (with a reason)', async () => {
    const files = read(join(import.meta.dirname)).filter((f) => f.endsWith('.ts') && !f.endsWith('catalog.test.ts'))
    const sources = files.map((f) => readFileSync(f, 'utf8')).join('\n')
    const allow = readFileSync(join(import.meta.dirname, 'constraint-allowlist.txt'), 'utf8')
      .split('\n').filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) => {
        const [pattern, reason] = l.split('|').map((p) => p.trim())
        expect(reason, `allowlist line without a reason: ${l}`).toBeTruthy()
        return new RegExp('^' + pattern!.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
      })
    const { rows } = await pool.query(`
      select conname as name from pg_constraint where connamespace = 'public'::regnamespace and contype <> 'n' -- Postgres 18 lists every NOT NULL as its own constraint row (table_column_not_null); those are covered by the not-null tests
      union select indexname from pg_indexes where schemaname = 'public'
      union select t.tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid where not t.tgisinternal and c.relnamespace = 'public'::regnamespace`)
    const uncovered = rows.map((r) => String(r.name)).filter((n) => !sources.includes(n) && !allow.some((re) => re.test(n))).sort()
    expect(uncovered, 'add a violating-row test that names it, or an allowlist line with a reason').toEqual([])
  })
})
