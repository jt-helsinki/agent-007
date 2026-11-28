import { Pool } from 'pg'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newGraph, newMovement, openDb } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)
beforeEach(() => truncateAllPublicTables(pool)) // other files leave rows behind; the single-workspace index allows only one workspace

describe('generic test cleanup', () => {
  it('empties every public table in one statement (queried from the catalog, so new tables are covered) and keeps migration bookkeeping', async () => {
    const g = await newGraph(db)
    await newMovement(db, g.workspace.id, g.product.id)
    await pool.query(`insert into spike_draft (title) values ('x')`)
    await pool.query('drop table if exists zz_extra')
    await pool.query('create table zz_extra (id int)')
    try {
      await pool.query('insert into zz_extra values (1)')
      await truncateAllPublicTables(pool)
      const tables = (await pool.query(`select tablename from pg_tables where schemaname = 'public'`)).rows.map((r) => String(r.tablename))
      expect(tables).toContain('zz_extra')
      for (const table of tables) {
        const { rows } = await pool.query(`select count(*)::int as n from "${table}"`)
        expect(rows[0].n, table).toBe(0)
      }
      expect((await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n).toBeGreaterThan(0)
    } finally {
      await pool.query('drop table if exists zz_extra')
    }
  })

  it('refuses to truncate when connected to any database that is not a test database', async () => {
    const url = new URL(process.env.DATABASE_URL!)
    url.pathname = '/postgres'
    const other = new Pool({ connectionString: url.toString() })
    try {
      await expect(truncateAllPublicTables(other)).rejects.toThrow(/Refusing to truncate/)
    } finally {
      await other.end()
    }
  })

  it('empties Graphile Worker job data too (but keeps its migration bookkeeping); truncateAllPublicTables deliberately leaves it alone', async () => {
    await pool.query(`select graphile_worker.add_job('system.ping', '{}'::json, queue_name => 'q1')`)
    await truncateAllPublicTables(pool)
    expect((await pool.query('select count(*)::int as n from graphile_worker._private_jobs')).rows[0].n).toBe(1)
    await truncateGraphileTables(pool)
    for (const table of ['_private_jobs', '_private_tasks', '_private_job_queues', '_private_known_crontabs']) {
      expect((await pool.query(`select count(*)::int as n from graphile_worker.${table}`)).rows[0].n, table).toBe(0)
    }
    expect((await pool.query('select count(*)::int as n from graphile_worker.migrations')).rows[0].n).toBeGreaterThan(0)
  })

  it('refuses to truncate the graphile schema of a database that is not a test database', async () => {
    const url = new URL(process.env.DATABASE_URL!)
    url.pathname = '/postgres'
    const other = new Pool({ connectionString: url.toString() })
    try {
      await expect(truncateGraphileTables(other)).rejects.toThrow(/Refusing to truncate/)
    } finally {
      await other.end()
    }
  })
})
