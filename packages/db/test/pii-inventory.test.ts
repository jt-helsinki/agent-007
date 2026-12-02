// Personal-data inventory guard (task H04). Every table and column whose NAME suggests personal data (buyer, customer, email, phone, address, ...) must
// be listed in docs/privacy.md between the pii-inventory markers, and every listed entry must still exist. Adding such a column therefore needs a
// documented decision about what it holds and how long it is kept; this test cannot see what a jsonb column holds (see docs/privacy.md, "Where buyer
// data must not go", which the payload tests in order-ingestion.test.ts cover). No database needed.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { is } from 'drizzle-orm'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import * as schema from '../src/schema/index.ts'

const COLUMN_PATTERN = /buyer|customer|e_?mail|phone|address|postal|postcode|zip_?code|recipient|first_?name|last_?name|full_?name|surname|birth|country|contact|ship_?to|user_?agent|passport|national_?id|tax_?id|vat_?id/i
const TABLE_PATTERN = /^(customer|buyer|recipient|address|contact)/i

function schemaHits(): string[] {
  const hits = new Set<string>()
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue
    const config = getTableConfig(value)
    if (TABLE_PATTERN.test(config.name)) hits.add(`${config.name}.*`)
    for (const column of config.columns) if (COLUMN_PATTERN.test(column.name)) hits.add(`${config.name}.${column.name}`)
  }
  return [...hits].sort()
}

function documented(): string[] {
  const text = readFileSync(join(__dirname, '../../../docs/privacy.md'), 'utf8')
  const block = /<!-- pii-inventory:start -->([\s\S]*?)<!-- pii-inventory:end -->/.exec(text)
  expect(block, 'docs/privacy.md must contain the pii-inventory markers').not.toBeNull()
  return [...block![1]!.matchAll(/^\|\s*`([a-z_]+\.[a-z_*]+)`\s*\|/gm)].map((m) => m[1]!).sort()
}

describe('personal-data inventory', () => {
  it('finds the tables the scan is meant to find', () => {
    expect(schemaHits()).toEqual(expect.arrayContaining(['customer_orders.buyer_ref', 'user.email']))
  })
  it('every personal-data looking table or column in the schema is listed in docs/privacy.md', () => {
    const listed = new Set(documented())
    expect(schemaHits().filter((hit) => !listed.has(hit)), 'add the entry to docs/privacy.md with what it holds and its retention').toEqual([])
  })
  it('every listed entry still exists (a stale inventory is as misleading as a missing one)', () => {
    const hits = new Set(schemaHits())
    expect(documented().filter((entry) => !hits.has(entry))).toEqual([])
  })
})
