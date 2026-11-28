import { sql } from 'drizzle-orm'
import { char, check, pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { createdAt, currencyCheck, id, notBlank, updatedAt, version, versionCheck } from './columns.ts'

/** The single workspace of decision #11 (a unique index on a constant, workspaces_single, enforces it: migration 0006). */
export const workspaces = pgTable(
  'workspaces',
  {
    id: id(),
    name: text('name').notNull(),
    defaultCurrency: char('default_currency', { length: 3 }),
    timezone: text('timezone'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    versionCheck('workspaces', t.version),
    notBlank('workspaces_name_not_blank', t.name),
    check('workspaces_default_currency_format', sql`${t.defaultCurrency} is null or ${t.defaultCurrency} ~ '^[A-Z]{3}$'`),
  ],
)

export const workspaceId = () =>
  uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'restrict' })
