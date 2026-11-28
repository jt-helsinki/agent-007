import { sql } from 'drizzle-orm'
import { bigint, char, check, integer, timestamp, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core'

// Shared column builders. Rules every business table follows (docs/data-model.md):
// - uuid primary key from gen_random_uuid(), workspace_id (FK to workspaces, never cascading), timestamptz created_at/updated_at;
// - editable records carry an integer `version` that starts at 1 and is bumped by version-checked updates;
// - money is bigint minor units next to a char(3) ISO 4217 currency (decision #79), quantities are integers.

export const id = () => uuid('id').primaryKey().defaultRandom()

export const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

export const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date())

export const version = () => integer('version').notNull().default(1)

/** Money in minor units (for example cents). mode 'bigint' keeps full precision in JavaScript. */
export const minor = (name: string) => bigint(name, { mode: 'bigint' })

export const currency = (name = 'currency') => char(name, { length: 3 })

/** CHECK helpers. Constraint names are explicit so tests and error messages can refer to them. */
export const currencyCheck = (name: string, column: AnyPgColumn) => check(name, sql`${column} ~ '^[A-Z]{3}$'`)

export const versionCheck = (table: string, column: AnyPgColumn) => check(`${table}_version_positive`, sql`${column} >= 1`)

// Values are constants from this repository (never user input), so they are inlined as SQL literals.
export const oneOf = (name: string, column: AnyPgColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(', '))})`)

export const nonNegative = (name: string, column: AnyPgColumn) => check(name, sql`${column} >= 0`)


/**
 * Rejects empty and whitespace-only text of ANY kind: ASCII space, tab, newline, CR, VT, FF (the POSIX space class) and the
 * no-break space (chr(160), which the class does not cover in every locale). btrim only strips plain spaces, so it is not used.
 */
export const notBlank = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} !~ ('^[[:space:]' || chr(160) || ']*$')`)
