import { sql } from 'drizzle-orm'
import { check, index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { DIFFERENCE_KINDS, DIFFERENCE_STATUSES, IGNORE_REASONS, RECONCILE_RUN_CODES, RESOLUTION_CHOICES } from '@marketplace/domain'
import { createdAt, id, oneOf, updatedAt, version, versionCheck } from './columns.ts'
import { listings, marketplaceAccounts } from './marketplace.ts'
import { workspaceId } from './workspace.ts'

/** Run status of one account's reconciliation (task S04). `skipped`: the run could not compare (no listing operation, account not ready); the code says why. */
export const RECONCILE_RUN_STATUSES = ['idle', 'running', 'succeeded', 'partial', 'failed', 'skipped'] as const

/**
 * One difference between a marketplace account and the local listings (task S04, requirement R21): an external edit, a state mismatch, a
 * listing missing at the provider, an orphan (a remote listing nobody here owns) or an unreadable one. A RECORD, never a write: nothing is
 * changed at the provider or in the listing's content because a row exists here; only the owner's explicit resolution does that.
 * One row per account and remote listing id (a repeated run updates it). `fields`, `remote` and `baseline` hold fixed codes and minimal
 * values (state, revision token, quantity, price, the owner's own listing title): never buyer data, never provider error text.
 * `version` moves when the difference itself changes (not when it is merely seen again), so a resolution that carries the version it
 * previewed is refused when the remote moved in between.
 */
export const reconciliationDifferences = pgTable(
  'reconciliation_differences',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    /** The local listing, when there is one (an orphan has none until it is adopted). */
    listingId: uuid('listing_id').references(() => listings.id, { onDelete: 'restrict' }),
    externalListingId: text('external_listing_id').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('open'),
    fields: jsonb('fields').notNull().default(sql`'[]'::jsonb`),
    remote: jsonb('remote').notNull().default(sql`'{}'::jsonb`),
    baseline: jsonb('baseline').notNull().default(sql`'{}'::jsonb`),
    /** The remote revision token of this difference (null for missing and unknown): what an ignore is tied to. */
    remoteRevision: text('remote_revision'),
    /** `unknown` only: the adapter's closed error code. */
    detailCode: text('detail_code'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolution: text('resolution'),
    ignoreReason: text('ignore_reason'),
    ignoredRevision: text('ignored_revision'),
    /** How many times a resolved or ignored difference came back. */
    reopenCount: integer('reopen_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('reconciliation_differences_account_external_unique').on(t.accountId, t.externalListingId),
    index('reconciliation_differences_workspace_status_idx').on(t.workspaceId, t.status, t.kind),
    index('reconciliation_differences_listing_idx').on(t.listingId),
    versionCheck('reconciliation_differences', t.version),
    oneOf('reconciliation_differences_kind_valid', t.kind, DIFFERENCE_KINDS),
    oneOf('reconciliation_differences_status_valid', t.status, DIFFERENCE_STATUSES),
    oneOf('reconciliation_differences_resolution_valid', t.resolution, [...RESOLUTION_CHOICES, 'no_longer_differs']),
    oneOf('reconciliation_differences_ignore_reason_valid', t.ignoreReason, IGNORE_REASONS),
    check('reconciliation_differences_fields_is_array', sql`jsonb_typeof(${t.fields}) = 'array'`),
    check('reconciliation_differences_remote_is_object', sql`jsonb_typeof(${t.remote}) = 'object'`),
    check('reconciliation_differences_baseline_is_object', sql`jsonb_typeof(${t.baseline}) = 'object'`),
    check('reconciliation_differences_detail_code_format', sql`${t.detailCode} is null or ${t.detailCode} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check('reconciliation_differences_resolved_pair', sql`(${t.status} = 'open') = (${t.resolvedAt} is null)`),
    check('reconciliation_differences_reopen_nonnegative', sql`${t.reopenCount} >= 0`),
  ],
)

/**
 * The state of the reconciliation of ONE account (task S04): the lease that lets a single run win, when it last ran, how it ended (a fixed
 * code) and the counts. `claim` and `claimed_at` are both-or-neither; a lease older than the run limit is taken over.
 */
export const reconciliationRuns = pgTable(
  'reconciliation_runs',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('idle'),
    claim: uuid('claim'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    /** The owner asked for a run now (`requestReconciliation`). */
    requestedAt: timestamp('requested_at', { withTimezone: true }),
    lastStartedAt: timestamp('last_started_at', { withTimezone: true }),
    lastFinishedAt: timestamp('last_finished_at', { withTimezone: true }),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    /** Fixed code of the last run (`ok`, `partial`, `list_unsupported`, `rate_limited`, ...). */
    lastCode: text('last_code'),
    counts: jsonb('counts').notNull().default(sql`'{}'::jsonb`),
    runCount: integer('run_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('reconciliation_runs_account_unique').on(t.accountId),
    index('reconciliation_runs_workspace_idx').on(t.workspaceId),
    versionCheck('reconciliation_runs', t.version),
    oneOf('reconciliation_runs_status_valid', t.status, RECONCILE_RUN_STATUSES),
    oneOf('reconciliation_runs_last_code_valid', t.lastCode, RECONCILE_RUN_CODES),
    check('reconciliation_runs_claim_pair', sql`(${t.claim} is null) = (${t.claimedAt} is null)`),
    check('reconciliation_runs_counts_is_object', sql`jsonb_typeof(${t.counts}) = 'object'`),
    check('reconciliation_runs_run_count_nonnegative', sql`${t.runCount} >= 0`),
  ],
)
