import { sql } from 'drizzle-orm'
import { boolean, char, check, customType, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { user } from './auth.ts'
import { products } from './catalog.ts'
import { createdAt, id, minor, nonNegative, notBlank, oneOf, updatedAt, version, versionCheck } from './columns.ts'
import { listingDesiredState, listingObservedState, listingOperationState } from './enums.ts'
import { workspaceId } from './workspace.ts'
import { ACCOUNT_ENVIRONMENTS, ACCOUNT_HEALTH } from '@marketplace/domain'

/** bytea as a Node Buffer (the credential vault stores sealed blobs; drizzle's pg-core has no builtin for it). */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })

/**
 * A connected marketplace account. NEVER store marketplace tokens in the `user` table (there is no auth `account` table any more), and never store them in
 * clear here: `credential_ref` is only a reference to an encrypted credential record (the encryption key and the store arrive
 * with task M03). A test fails if a column named like a token, secret or password is added to this table.
 */
export const marketplaceAccounts = pgTable(
  'marketplace_accounts',
  {
    id: id(),
    workspaceId: workspaceId(),
    providerKey: text('provider_key').notNull(),
    displayName: text('display_name').notNull(),
    externalAccountId: text('external_account_id').notNull(),
    region: text('region'),
    environment: text('environment').notNull().default('mock'),
    /** Reference into `marketplace_credentials` (task M03); null = disconnected. Never returned to the browser. */
    credentialRef: text('credential_ref'),
    capabilities: jsonb('capabilities').notNull().default(sql`'{}'::jsonb`),
    enabled: boolean('enabled').notNull().default(false),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    health: text('health').notNull().default('unknown'),
    /** Task M03: scopes the owner granted (provider vocabulary; names are not secrets), the access token's expiry, the fixed reason code of the last health check. */
    grantedScopes: jsonb('granted_scopes').notNull().default(sql`'[]'::jsonb`),
    accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }),
    healthReason: text('health_reason'),
    /** Last health check of any outcome; `last_sync_at` is the last SUCCESSFUL one (healthy or degraded). */
    healthCheckedAt: timestamp('health_checked_at', { withTimezone: true }),
    connectedAt: timestamp('connected_at', { withTimezone: true }),
    disconnectedAt: timestamp('disconnected_at', { withTimezone: true }),
    /** One refresher at a time across web and worker: a claim token with a lease (REFRESH_LEASE_MS), fenced on commit. */
    refreshClaim: uuid('refresh_claim'),
    refreshClaimedAt: timestamp('refresh_claimed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('marketplace_accounts_provider_account_env_unique').on(t.workspaceId, t.providerKey, t.externalAccountId, t.environment),
    index('marketplace_accounts_workspace_enabled_idx').on(t.workspaceId, t.enabled),
    versionCheck('marketplace_accounts', t.version),
    check('marketplace_accounts_provider_key_format', sql`${t.providerKey} ~ '^[a-z][a-z0-9_]*$'`),
    oneOf('marketplace_accounts_environment_valid', t.environment, ACCOUNT_ENVIRONMENTS),
    oneOf('marketplace_accounts_health_valid', t.health, ACCOUNT_HEALTH),
    check('marketplace_accounts_capabilities_is_object', sql`jsonb_typeof(${t.capabilities}) = 'object'`),
    check('marketplace_accounts_granted_scopes_is_array', sql`jsonb_typeof(${t.grantedScopes}) = 'array'`),
    check('marketplace_accounts_health_reason_format', sql`${t.healthReason} is null or ${t.healthReason} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    // A credential reference and a refresh claim are both-or-neither with their time.
    check('marketplace_accounts_refresh_claim_pair', sql`(${t.refreshClaim} is null) = (${t.refreshClaimedAt} is null)`),
  ],
)

/**
 * Encrypted credentials of marketplace accounts (task M03, decision #114). One row per credential reference: AES-256-GCM sealed JSON (access
 * token, refresh token, expiry, scopes) in `sealed` = version byte, 96-bit random nonce, ciphertext, 128-bit tag. The additional authenticated data
 * binds workspace id, account id and reference, so a blob copied to another row or account does not open. `key_id` names the key of the ring
 * (environment MARKETPLACE_CREDENTIAL_KEYS) that sealed it, for rotation. No plaintext column exists; a test lists the columns.
 * `account_id` has NO foreign key on purpose: the adapter stores the credential during the authorisation callback, before the account row exists
 * (the account id is allocated first); orphans from an abandoned callback are purged by `purgeOrphanCredentials`. The audit log never sees any of this.
 */
export const marketplaceCredentials = pgTable(
  'marketplace_credentials',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull(),
    ref: text('ref').notNull(),
    keyId: text('key_id').notNull(),
    sealed: bytea('sealed').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('marketplace_credentials_account_ref_unique').on(t.accountId, t.ref),
    index('marketplace_credentials_workspace_idx').on(t.workspaceId, t.keyId),
    check('marketplace_credentials_ref_format', sql`${t.ref} ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$'`),
    check('marketplace_credentials_key_id_format', sql`${t.keyId} ~ '^[a-z][a-z0-9_-]{0,23}$'`),
    check('marketplace_credentials_sealed_size', sql`length(${t.sealed}) between 29 and 16384`),
  ],
)

/**
 * One authorisation attempt (task M03): the OAuth `state` (stored only as its SHA-256), the PKCE verifier (sealed with the credential key ring,
 * the id of the row is part of the additional data), bound to workspace, user, session and provider, valid 10 minutes, used once. `account_id` is
 * allocated at the start (the reconnect target, or the id the new account will get). Rows are deleted by the next attempt after they expire.
 */
export const marketplaceOauthStates = pgTable(
  'marketplace_oauth_states',
  {
    id: id(),
    workspaceId: workspaceId(),
    userId: uuid('user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
    // The Clerk session id (`sess_...`, text, not a uuid; before task H13 it was a Better Auth session uuid): the OAuth state is bound to the session that began it.
    sessionId: text('session_id').notNull(),
    providerKey: text('provider_key').notNull(),
    environment: text('environment').notNull(),
    region: text('region'),
    label: text('label'),
    accountId: uuid('account_id').notNull(),
    reconnect: boolean('reconnect').notNull().default(false),
    redirectUri: text('redirect_uri').notNull(),
    stateHash: char('state_hash', { length: 64 }).notNull(),
    keyId: text('key_id').notNull(),
    sealedVerifier: bytea('sealed_verifier').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('marketplace_oauth_states_hash_unique').on(t.stateHash),
    index('marketplace_oauth_states_expiry_idx').on(t.expiresAt),
    check('marketplace_oauth_states_provider_key_format', sql`${t.providerKey} ~ '^[a-z][a-z0-9_]*$'`),
    oneOf('marketplace_oauth_states_environment_valid', t.environment, ACCOUNT_ENVIRONMENTS),
    check('marketplace_oauth_states_hash_format', sql`${t.stateHash} ~ '^[0-9a-f]{64}$'`),
    check('marketplace_oauth_states_expiry_after_creation', sql`${t.expiresAt} > ${t.createdAt}`),
  ],
)

export const listings = pgTable(
  'listings',
  {
    id: id(),
    workspaceId: workspaceId(),
    productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'restrict' }),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    externalListingId: text('external_listing_id'),
    externalOfferId: text('external_offer_id'),
    /** Task M05: the provider's opaque revision token of the remote listing as we last observed or wrote it. Sent as `expectedRemoteRevision`; a mismatch is `stale_revision`, never an overwrite. */
    remoteRevision: text('remote_revision'),
    categoryId: text('category_id'),
    // Listing state dimensions (architecture section 6): desired, observed, operation, plus error, last observed time, drift.
    desiredState: listingDesiredState('desired_state').notNull().default('inactive'),
    observedState: listingObservedState('observed_state').notNull().default('unknown'),
    operationState: listingOperationState('operation_state').notNull().default('idle'),
    desiredQuantity: integer('desired_quantity'),
    observedQuantity: integer('observed_quantity'),
    priceMinor: minor('price_minor'),
    currency: char('currency', { length: 3 }),
    overrides: jsonb('overrides').notNull().default(sql`'{}'::jsonb`),
    lastError: text('last_error'),
    lastObservedAt: timestamp('last_observed_at', { withTimezone: true }),
    externalUrl: text('external_url'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    drift: boolean('drift').notNull().default(false),
    /** Task S04: remote values the owner ADOPTED (title, price) and the revision token they belong to. Used as the comparison baseline only while it equals `remote_revision`; any later write moves the token and retires it. Never sent to a provider. */
    reconciledBaseline: jsonb('reconciled_baseline'),
    /** The last published (approved) revision; an active listing keeps it until updated explicitly. */
    publishedRevisionId: uuid('published_revision_id').references((): AnyPgColumn => listingRevisions.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    // One managed listing per product and account in the MVP.
    unique('listings_product_account_unique').on(t.productId, t.accountId),
    index('listings_workspace_state_idx').on(t.workspaceId, t.desiredState, t.observedState),
    index('listings_account_state_idx').on(t.accountId, t.observedState, t.operationState),
    // Task H05: the "drifted" filter of the matrix and the flat table reads the few drifted rows, not all of them (EXPLAIN-tested, test/perf-smoke.test.ts).
    index('listings_drift_idx').on(t.workspaceId, t.accountId).where(sql`${t.drift}`),
    // An external listing or offer ID belongs to at most one listing per account.
    uniqueIndex('listings_account_external_listing_unique').on(t.accountId, t.externalListingId).where(sql`${t.externalListingId} is not null`),
    uniqueIndex('listings_account_external_offer_unique').on(t.accountId, t.externalOfferId).where(sql`${t.externalOfferId} is not null`),
    versionCheck('listings', t.version),
    nonNegative('listings_desired_quantity_nonnegative', t.desiredQuantity),
    nonNegative('listings_observed_quantity_nonnegative', t.observedQuantity),
    nonNegative('listings_price_nonnegative', t.priceMinor),
    check('listings_price_currency_pair', sql`(${t.priceMinor} is null) = (${t.currency} is null)`),
    check('listings_currency_format', sql`${t.currency} is null or ${t.currency} ~ '^[A-Z]{3}$'`),
    check('listings_overrides_is_object', sql`jsonb_typeof(${t.overrides}) = 'object'`),
    check('listings_reconciled_baseline_is_object', sql`${t.reconciledBaseline} is null or jsonb_typeof(${t.reconciledBaseline}) = 'object'`),
  ],
)

/** Immutable approved payloads: trigger listing_revisions_guard refuses changes to the payload columns. */
export const listingRevisions = pgTable(
  'listing_revisions',
  {
    id: id(),
    workspaceId: workspaceId(),
    listingId: uuid('listing_id').notNull().references(() => listings.id, { onDelete: 'restrict' }),
    revisionNumber: integer('revision_number').notNull(),
    productVersion: integer('product_version').notNull(),
    payload: jsonb('payload').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    payloadHash: char('payload_hash', { length: 64 }).notNull(),
    /** Task M04: the local validation as it was when the revision was approved (issue codes and counts, never provider text). Immutable like the payload; null for a revision made before M04. */
    validationSnapshot: jsonb('validation_snapshot'),
    approvedBy: uuid('approved_by').references(() => user.id, { onDelete: 'restrict' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('listing_revisions_listing_number_unique').on(t.listingId, t.revisionNumber),
    index('listing_revisions_workspace_idx').on(t.workspaceId, t.createdAt),
    check('listing_revisions_number_positive', sql`${t.revisionNumber} >= 1`),
    check('listing_revisions_product_version_positive', sql`${t.productVersion} >= 1`),
    check('listing_revisions_payload_hash_format', sql`${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
    check('listing_revisions_payload_is_object', sql`jsonb_typeof(${t.payload}) = 'object'`),
    check('listing_revisions_validation_snapshot_is_object', sql`${t.validationSnapshot} is null or jsonb_typeof(${t.validationSnapshot}) = 'object'`),
    check('listing_revisions_approval_pair', sql`(${t.approvedBy} is null) = (${t.approvedAt} is null)`),
  ],
)

/** Historical external IDs and offer IDs so a delayed order still resolves after relisting. */
export const listingExternalRefs = pgTable(
  'listing_external_refs',
  {
    id: id(),
    workspaceId: workspaceId(),
    listingId: uuid('listing_id').notNull().references(() => listings.id, { onDelete: 'restrict' }),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    refType: text('ref_type').notNull(),
    reference: text('reference').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('listing_external_refs_account_type_reference_unique').on(t.accountId, t.refType, t.reference),
    index('listing_external_refs_listing_idx').on(t.listingId),
    oneOf('listing_external_refs_type_valid', t.refType, ['listing_id', 'offer_id', 'sku']),
    notBlank('listing_external_refs_reference_not_blank', t.reference),
  ],
)

export const categoryMappings = pgTable(
  'category_mappings',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    internalCategory: text('internal_category').notNull(),
    externalCategoryId: text('external_category_id').notNull(),
    rules: jsonb('rules').notNull().default(sql`'{}'::jsonb`),
    requiredFields: jsonb('required_fields').notNull().default(sql`'[]'::jsonb`),
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('category_mappings_account_internal_unique').on(t.accountId, t.internalCategory),
    index('category_mappings_workspace_idx').on(t.workspaceId),
    versionCheck('category_mappings', t.version),
    check('category_mappings_required_fields_is_array', sql`jsonb_typeof(${t.requiredFields}) = 'array'`),
  ],
)

export const shippingProfiles = pgTable(
  'shipping_profiles',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    externalProfileId: text('external_profile_id').notNull(),
    name: text('name').notNull(),
    rules: jsonb('rules').notNull().default(sql`'{}'::jsonb`),
    requiredFields: jsonb('required_fields').notNull().default(sql`'[]'::jsonb`),
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('shipping_profiles_account_external_unique').on(t.accountId, t.externalProfileId),
    index('shipping_profiles_workspace_idx').on(t.workspaceId),
    versionCheck('shipping_profiles', t.version),
    check('shipping_profiles_required_fields_is_array', sql`jsonb_typeof(${t.requiredFields}) = 'array'`),
  ],
)
