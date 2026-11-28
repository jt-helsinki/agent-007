import { integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

/**
 * SPIKE (task F01): a deliberately minimal table that exists only to prove a version-checked update and an
 * optimistic mutation with rollback. Task I05 drops it (the real schema is in the other files of this folder).
 */
export const spikeDraft = pgTable('spike_draft', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
