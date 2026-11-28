import { INT64_MAX, INT64_MIN, formatMoney, money, moneyToJSON, parseMoney, type Currency } from '@marketplace/domain'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { schema as s } from '../src/index.ts'
import { expectDbError, newAccount, newProduct, newWorkspace, openDb, PG, resetTables } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)
beforeEach(() => resetTables(pool))

describe('money through a real bigint column at the int64 boundary', () => {
  // financial_entries.amount_minor is a signed bigint with no sign CHECK; products.default_price_minor is bigint >= 0.
  const cases: [Currency, bigint][] = [
    ['EUR', INT64_MAX], ['EUR', INT64_MIN], ['JPY', INT64_MAX], ['JPY', INT64_MIN], ['KWD', INT64_MAX], ['KWD', INT64_MIN], ['EUR', 0n], ['EUR', -1n],
  ]
  for (const [currency, minor] of cases) {
    it(`${currency} ${minor}: wire string in, the same digits out, with no precision loss`, async () => {
      const ws = await newWorkspace(db)
      const account = await newAccount(db, ws.id)
      const wire = moneyToJSON(money(minor, currency)) // what arrives over JSON: a decimal string
      const [row] = await db
        .insert(s.financialEntries)
        .values({ workspaceId: ws.id, accountId: account.id, entryType: 'adjustment', currency: wire.currency, amountMinor: BigInt(wire.minor), effectiveAt: new Date(), source: 'test' })
        .returning()
      expect(row!.amountMinor).toBe(minor) // drizzle bigint mode
      const raw = await pool.query('select amount_minor::text as t, amount_minor from financial_entries where id = $1', [row!.id])
      expect(raw.rows[0].t).toBe(minor.toString()) // the database's own text of the value
      expect(raw.rows[0].amount_minor).toBe(minor.toString()) // node-postgres returns bigint as a string: never a lossy number
      expect(BigInt(raw.rows[0].amount_minor)).toBe(minor)
      expect(formatMoney(money(BigInt(raw.rows[0].amount_minor), currency))).toBe(formatMoney(money(minor, currency)))
      expect(parseMoney(formatMoney(money(minor, currency)), currency, { allowNegative: true }).minor).toBe(minor)
    })
  }

  it('the non-negative price column takes INT64_MAX and refuses INT64_MAX + 1 and a negative price', async () => {
    const ws = await newWorkspace(db)
    const p = await newProduct(db, ws.id, { defaultPriceMinor: INT64_MAX })
    const [row] = await db.select().from(s.products).where(eq(s.products.id, p.id))
    expect(row!.defaultPriceMinor).toBe(INT64_MAX)
    await expectDbError(pool.query('update products set default_price_minor = $1 where id = $2', [(INT64_MAX + 1n).toString(), p.id]), { code: PG.overflow })
    await expectDbError(pool.query('update products set default_price_minor = -1 where id = $1', [p.id]), { code: PG.check, constraint: 'products_default_price_nonnegative' })
  })

  it('INT64_MIN - 1 is refused by the database as well as by the domain', async () => {
    const ws = await newWorkspace(db)
    const account = await newAccount(db, ws.id)
    await expectDbError(
      pool.query(
        `insert into financial_entries (workspace_id, account_id, entry_type, currency, amount_minor, effective_at, source) values ($1, $2, 'adjustment', 'EUR', $3, now(), 'test')`,
        [ws.id, account.id, (INT64_MIN - 1n).toString()],
      ),
      { code: PG.overflow },
    )
  })
})
