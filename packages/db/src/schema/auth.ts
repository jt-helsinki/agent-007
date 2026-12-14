// The local mirror of a person who signs in through Clerk (task H12, decision #158; Better Auth was removed in task H13, which dropped its `session`, `account` and
// `verification` tables in migration 0024). Clerk proves WHO is signing in; this row owns the uuid every other table references (`packages/db/src/clerk-users.ts`).
// Never `drizzle-kit push`, squash or regenerate committed migrations.
import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, boolean, uuid } from "drizzle-orm/pg-core";

export const user = pgTable("user", {
  id: uuid("id")
    .default(sql`pg_catalog.gen_random_uuid()`)
    .primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  /** Task H12 (decision #158): the Clerk user id (`user_...`) of a person who signs in through Clerk. NULL only for a row from before Clerk, which is linked at that person's first sign-in by verified e-mail. The local row is a MIRROR: it owns the uuid every other table references. */
  clerkUserId: text("clerk_user_id").unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});
