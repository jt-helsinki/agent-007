import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getTableName, is } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { PgTable } from 'drizzle-orm/pg-core'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { schema } from '../src/index.ts'
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrations.ts'
import {
  assertTestDatabaseUrl, createDatabaseIfMissing, databaseUrlFor, diffFingerprints, driftAgainstFreshMigration, dropDatabase, schemaFingerprint,
  testDatabaseName, testEmptyDatabaseName,
} from '../src/testing.ts'

const ownerUrl = process.env.DATABASE_URL!
const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] }
// The migrations written by hand (drizzle-kit cannot express them). 0004, 0006, 0007 and 0011 claim to be idempotent: a test runs them twice.
const HAND_WRITTEN = ['0004_immutability_triggers', '0006_triggers_and_single_workspace', '0007_stock_guard', '0011_media_kind_guard', '0015_listing_revisions_guard_validation']
const HISTORY = ['0000_sudden_turbo', '0001_luxuriant_leader', '0002_single_owner'] // applied in the dev database: never changes

// Derived from the Drizzle schema, so a new table cannot be forgotten here.
const EXPECTED_TABLES = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable)).map((t) => getTableName(t)).sort()

const tables = async (pool: Pool) =>
  (await pool.query(`select tablename from pg_tables where schemaname = 'public' order by tablename`)).rows.map((r) => String(r.tablename))

async function inScratch<T>(fn: (pool: Pool) => Promise<T>): Promise<T> {
  await dropDatabase(ownerUrl, testEmptyDatabaseName())
  await createDatabaseIfMissing(ownerUrl, testEmptyDatabaseName())
  const pool = new Pool({ connectionString: databaseUrlFor(ownerUrl, testEmptyDatabaseName()) })
  try {
    assertTestDatabaseUrl(databaseUrlFor(ownerUrl, testEmptyDatabaseName()), testEmptyDatabaseName())
    return await fn(pool)
  } finally {
    await pool.end()
    await dropDatabase(ownerUrl, testEmptyDatabaseName())
  }
}

describe('migrations', () => {
  const scratch: string[] = []
  beforeAll(() => assertTestDatabaseUrl(ownerUrl))
  afterAll(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

  it('keeps the journal append-only: history first, strictly increasing `when`, one SQL file per entry', () => {
    const tags = journal.entries.map((e) => e.tag)
    expect(tags.slice(0, 3)).toEqual(HISTORY)
    // The migrator applies only migrations whose `when` is greater than the last applied one: a non-monotonic entry is skipped silently.
    for (let i = 1; i < journal.entries.length; i++) {
      expect(journal.entries[i]!.when, `${tags[i]} must be later than ${tags[i - 1]}`).toBeGreaterThan(journal.entries[i - 1]!.when)
    }
    const files = readdirSync(MIGRATIONS_FOLDER).filter((f) => f.endsWith('.sql')).map((f) => f.replace(/\.sql$/, '')).sort()
    expect(files).toEqual([...tags].sort())
    tags.forEach((tag, i) => expect(tag.startsWith(String(i).padStart(4, '0') + '_'), tag).toBe(true))
    for (const tag of HAND_WRITTEN) expect(tags).toContain(tag)
  })

  it('applies from an empty database and creates the expected tables, the single-owner index and the ledger trigger', async () => {
    await inScratch(async (pool) => {
      expect(await tables(pool)).toEqual([])
      await runMigrations(pool)
      expect(await tables(pool)).toEqual(EXPECTED_TABLES)
      const applied = await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')
      expect(applied.rows[0].n).toBe(journal.entries.length)
      // Task H12 (decision #158): migration 0023 removed the one-user index; the Clerk id is unique.
      const idx = await pool.query(`select 1 from pg_indexes where indexname = 'user_single_owner'`)
      expect(idx.rowCount).toBe(0)
      const clerk = await pool.query(`select 1 from pg_constraint where conname = 'user_clerk_user_id_unique' and contype = 'u'`)
      expect(clerk.rowCount).toBe(1)
      const trg = await pool.query(`select tgname from pg_trigger where not tgisinternal and tgname not like '%\\_set\\_updated\\_at' order by tgname`)
      expect(trg.rows.map((r) => r.tgname)).toEqual([
        'audit_logs_immutable', 'financial_entries_immutable', 'inventory_movements_immutable', 'job_retry_events_no_update', 'listing_revisions_guard',
        'listing_revisions_no_delete', 'listing_revisions_set_once', 'product_images_guard', 'products_stock_guard',
      ])
      expect((await pool.query(`select 1 from pg_indexes where indexname = 'workspaces_single'`)).rowCount).toBe(1)
      await runMigrations(pool) // re-running is a no-op
      expect((await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n).toBe(journal.entries.length)
    })
  })

  it('applies incrementally on top of a database that already has 0000-0002 and real rows', async () => {
    const old = mkdtempSync(join(tmpdir(), 'mm-migrations-'))
    scratch.push(old)
    cpSync(MIGRATIONS_FOLDER, old, { recursive: true })
    const oldJournal = { ...JSON.parse(readFileSync(join(old, 'meta', '_journal.json'), 'utf8')) }
    oldJournal.entries = oldJournal.entries.slice(0, 3)
    writeFileSync(join(old, 'meta', '_journal.json'), JSON.stringify(oldJournal))
    await inScratch(async (pool) => {
      await migrate(drizzle(pool), { migrationsFolder: old })
      expect(await tables(pool)).toEqual(['account', 'session', 'spike_draft', 'user', 'verification'])
      await pool.query(`insert into spike_draft (title) values ('kept 1'), ('kept 2')`)
      await pool.query(`insert into "user" (name, email) values ('Owner', 'owner@example.test')`)
      await runMigrations(pool)
      expect(await tables(pool)).toEqual(EXPECTED_TABLES)
      // 0008 (task I05) drops the throwaway spike table on purpose, rows included.
      expect(await tables(pool)).not.toContain('spike_draft')
      expect((await pool.query(`select email from "user"`)).rows).toEqual([{ email: 'owner@example.test' }])
      expect((await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n).toBe(journal.entries.length)
    })
  })

  it('has applied every committed migration to the test database, and the guard refuses other databases', async () => {
    const pool = new Pool({ connectionString: ownerUrl })
    try {
      expect((await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n).toBe(journal.entries.length)
    } finally {
      await pool.end()
    }
    expect(() => assertTestDatabaseUrl(databaseUrlFor(ownerUrl, 'marketplace_dev'))).toThrow(/Refusing/)
    expect(() => assertTestDatabaseUrl(`postgres://u:p@db.example.com:5432/${testDatabaseName()}`)).toThrow(/Refusing/)
    expect(() => assertTestDatabaseUrl(databaseUrlFor(ownerUrl, testDatabaseName()))).not.toThrow()
  })

  it('leaves the test database exactly as a fresh migration would (no drift), and the fingerprint notices a dropped constraint', async () => {
    const pool = new Pool({ connectionString: ownerUrl })
    try {
      const drift = await driftAgainstFreshMigration(ownerUrl, pool)
      expect(drift, 'test database drifted: drop it and rerun').toEqual([])
    } finally {
      await pool.end()
    }
    await inScratch(async (scratchPool) => {
      await runMigrations(scratchPool)
      const before = await schemaFingerprint(scratchPool)
      await scratchPool.query('alter table products drop constraint products_on_hand_nonnegative')
      const diff = diffFingerprints(before, await schemaFingerprint(scratchPool))
      expect(diff.join('\n')).toContain('- constraint products products_on_hand_nonnegative')
      await scratchPool.query('drop trigger inventory_movements_immutable on inventory_movements')
      expect(diffFingerprints(before, await schemaFingerprint(scratchPool)).join('\n')).toContain('inventory_movements_immutable')
    })
  })

  it('runs the hand-written migrations twice without error (they claim to be idempotent)', async () => {
    await inScratch(async (pool) => {
      await runMigrations(pool)
      const before = await schemaFingerprint(pool)
      for (const tag of HAND_WRITTEN) {
        const statements = readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), 'utf8').split('--> statement-breakpoint')
        for (let round = 0; round < 2; round++) for (const statement of statements) await pool.query(statement)
      }
      expect(diffFingerprints(before, await schemaFingerprint(pool))).toEqual([])
    })
  })

  it('serialises two concurrent runners with an advisory lock (both succeed, each migration is applied once)', async () => {
    await inScratch(async (pool) => {
      const second = new Pool({ connectionString: databaseUrlFor(ownerUrl, testEmptyDatabaseName()) })
      try {
        await Promise.all([runMigrations(pool), runMigrations(second), runMigrations(pool)])
      } finally {
        await second.end()
      }
      expect((await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n).toBe(journal.entries.length)
      expect(await tables(pool)).toEqual(EXPECTED_TABLES)
    })
  })

  it('aborts 0005 instead of dropping data when ai_generations or telegram_messages already hold rows, leaving the database unchanged', async () => {
    const old = mkdtempSync(join(tmpdir(), 'mm-migrations-'))
    scratch.push(old)
    cpSync(MIGRATIONS_FOLDER, old, { recursive: true })
    const oldJournal = JSON.parse(readFileSync(join(old, 'meta', '_journal.json'), 'utf8'))
    oldJournal.entries = oldJournal.entries.slice(0, 5) // 0000-0004
    writeFileSync(join(old, 'meta', '_journal.json'), JSON.stringify(oldJournal))
    await inScratch(async (pool) => {
      await migrate(drizzle(pool), { migrationsFolder: old })
      const ws = (await pool.query(`insert into workspaces (name) values ('w') returning id`)).rows[0].id
      const p = (await pool.query(`insert into products (workspace_id, sku, original_title, currency) values ($1, 's', 't', 'EUR') returning id`, [ws])).rows[0].id
      await pool.query(`insert into ai_generations (workspace_id, product_id, input_hash, provider, model, prompt_version, schema_version, cost_minor, cost_currency)
        values ($1, $2, 'h', 'p', 'm', '1', 1, 5, 'USD')`, [ws, p])
      await expect(runMigrations(pool)).rejects.toThrow(/0005 aborted: ai_generations is not empty/)
      expect((await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n).toBe(5)
      expect((await pool.query(`select 1 from information_schema.columns where table_name = 'ai_generations' and column_name = 'cost_minor'`)).rowCount).toBe(1)
      expect((await pool.query('select cost_minor from ai_generations')).rows).toEqual([{ cost_minor: '5' }])
      await pool.query('delete from ai_generations')
      const sub = (await pool.query(`insert into telegram_submissions (workspace_id, chat_id, sender_id) values ($1, 1, 2) returning id`, [ws])).rows[0].id
      await pool.query(`insert into telegram_messages (workspace_id, submission_id, update_id, chat_id, message_id) values ($1, $2, 1, 1, 1)`, [ws, sub])
      await expect(runMigrations(pool)).rejects.toThrow(/0005 aborted: telegram_messages is not empty/)
      await pool.query('delete from telegram_messages')
      await runMigrations(pool) // empty again: applies
      expect((await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n).toBe(journal.entries.length)
    })
  })

  it('refuses to drop any database except the scratch one', async () => {
    await expect(dropDatabase(ownerUrl, 'marketplace_dev')).rejects.toThrow(/Refusing to drop/)
    await expect(dropDatabase(ownerUrl, testDatabaseName())).rejects.toThrow(/Refusing to drop/)
  })
})
