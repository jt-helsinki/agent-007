// A persistent record of what a provider adapter already applied (task E04a): the outcome of an idempotency key, and the remote id of a create that got that far.
// The Etsy adapter keeps these in memory by default, which a restart loses; this store keeps them in `provider_outcomes`. Two rules make it safe to rely on:
//  - it is a convenience, never the source of truth: a missing row only costs the adapter its shortcut (it falls back to scanning the remote);
//  - the row is tied to the account and takes its workspace from it (`insert ... select from marketplace_accounts`), so an unknown account id writes nothing.
// A value is checked with the caller's `parse` when it is read back, so a row that no longer fits the shape is treated as absent, never trusted. The window is
// `PROVIDER_OUTCOME_RETENTION_DAYS`: rows not updated within it are not returned and are deleted by the next write for the same account.
import { sql } from 'drizzle-orm'
import type { Db } from './client.ts'

export const PROVIDER_OUTCOME_RETENTION_DAYS = 30
export type ProviderOutcomeKind = 'outcome' | 'pending_create'
export type ProviderOutcomeStore<V> = {
  get(accountId: string, key: string): Promise<V | undefined>
  set(accountId: string, key: string, value: V): Promise<void>
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function createProviderOutcomeStore<V>(db: Db, kind: ProviderOutcomeKind, parse: (value: unknown) => V | undefined): ProviderOutcomeStore<V> {
  return {
    async get(accountId, key) {
      if (!UUID.test(accountId)) return undefined
      const { rows } = await db.execute<{ value: unknown }>(sql`
        select value from provider_outcomes
        where account_id = ${accountId}::uuid and kind = ${kind} and key = ${key}
          and updated_at > now() - make_interval(days => ${PROVIDER_OUTCOME_RETENTION_DAYS})`)
      return rows[0] ? parse(rows[0].value) : undefined
    },
    async set(accountId, key, value) {
      if (!UUID.test(accountId)) return
      await db.execute(sql`
        insert into provider_outcomes (workspace_id, account_id, kind, key, value)
        select a.workspace_id, a.id, ${kind}, ${key}, ${JSON.stringify(value)}::jsonb from marketplace_accounts a where a.id = ${accountId}::uuid
        on conflict (account_id, kind, key) do update set value = excluded.value`)
      await db.execute(sql`
        delete from provider_outcomes
        where account_id = ${accountId}::uuid and updated_at < now() - make_interval(days => ${PROVIDER_OUTCOME_RETENTION_DAYS})`)
    },
  }
}
