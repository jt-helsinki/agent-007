import { sql } from 'drizzle-orm'
import { bigint, boolean, char, check, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { user } from './auth.ts'
import { createdAt, currency, currencyCheck, id, minor, nonNegative, oneOf, updatedAt, version, versionCheck, notBlank } from './columns.ts'
import { productStatus } from './enums.ts'
import { workspaceId } from './workspace.ts'
import { AI_STATUSES, MEMBERSHIP_ROLES, MEDIA_KINDS, REVIEW_STATUSES, UPLOAD_STATES, VIDEO_MIMES } from '@marketplace/domain'

/** Owner role and unique membership; `operator` is every person after the first (task H12); viewer is a future role. `user` is the Clerk mirror. */
export const memberships = pgTable(
  'memberships',
  {
    id: id(),
    workspaceId: workspaceId(),
    userId: uuid('user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
    role: text('role').notNull().default('owner'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('memberships_workspace_user_unique').on(t.workspaceId, t.userId),
    // One owner per workspace.
    uniqueIndex('memberships_one_owner_per_workspace').on(t.workspaceId).where(sql`${t.role} = 'owner'`),
    index('memberships_user_idx').on(t.userId),
    oneOf('memberships_role_valid', t.role, MEMBERSHIP_ROLES),
  ],
)

export const products = pgTable(
  'products',
  {
    id: id(),
    workspaceId: workspaceId(),
    sku: text('sku').notNull(),
    originalTitle: text('original_title').notNull(),
    title: text('title'),
    description: text('description'),
    keywords: text('keywords').array().notNull().default(sql`'{}'::text[]`),
    category: text('category'),
    condition: text('condition'),
    attributes: jsonb('attributes').notNull().default(sql`'{}'::jsonb`),
    costMinor: minor('cost_minor'),
    defaultPriceMinor: minor('default_price_minor'),
    currency: currency().notNull(),
    location: text('location'),
    onHand: integer('on_hand').notNull().default(0),
    reserved: integer('reserved').notNull().default(0),
    status: productStatus('status').notNull().default('UNLISTED'),
    reviewStatus: text('review_status').notNull().default('draft'),
    /** Products with history are archived, never deleted. */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** Task H08 (decision #145): a DELETED product is hidden everywhere and its images, videos and files are purged; the row and its ledger and sales history stay (the stock ledger is immutable). Deleting also sets `archived_at`, so every existing "closed product" rule applies. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('products_workspace_sku_unique').on(t.workspaceId, t.sku),
    index('products_workspace_status_idx').on(t.workspaceId, t.status),
    index('products_workspace_review_idx').on(t.workspaceId, t.reviewStatus),
    index('products_workspace_created_idx').on(t.workspaceId, t.createdAt.desc(), t.id),
    index('products_active_workspace_created_idx').on(t.workspaceId, t.createdAt.desc(), t.id).where(sql`${t.archivedAt} is null`),
    versionCheck('products', t.version),
    currencyCheck('products_currency_format', t.currency),
    notBlank('products_sku_not_blank', t.sku),
    nonNegative('products_on_hand_nonnegative', t.onHand),
    nonNegative('products_reserved_nonnegative', t.reserved),
    check('products_reserved_within_on_hand', sql`${t.reserved} <= ${t.onHand}`),
    nonNegative('products_cost_nonnegative', t.costMinor),
    nonNegative('products_default_price_nonnegative', t.defaultPriceMinor),
    check('products_attributes_is_object', sql`jsonb_typeof(${t.attributes}) = 'object'`),
    oneOf('products_review_status_valid', t.reviewStatus, REVIEW_STATUSES),
  ],
)

export const productImages = pgTable(
  'product_images',
  {
    id: id(),
    workspaceId: workspaceId(),
    productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'restrict' }),
    /** Immutable object key (trigger product_images_guard). */
    storageKey: text('storage_key').notNull(),
    sha256: char('sha256', { length: 64 }).notNull(),
    mime: text('mime').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    position: integer('position').notNull().default(0),
    isPrimary: boolean('is_primary').notNull().default(false),
    uploadState: text('upload_state').notNull().default('pending'),
    /** Task C09: `video` rows are stored as originals only (no variants, never derived). Immutable (trigger product_images_guard). */
    mediaKind: text('media_kind').notNull().default('image'),
    variants: jsonb('variants').notNull().default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('product_images_workspace_storage_key_unique').on(t.workspaceId, t.storageKey),
    // At most one primary image per product (a product without images simply has none).
    uniqueIndex('product_images_one_primary_per_product').on(t.productId).where(sql`${t.isPrimary}`),
    index('product_images_product_position_idx').on(t.productId, t.position),
    check('product_images_sha256_format', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check('product_images_bytes_positive', sql`${t.bytes} > 0`),
    nonNegative('product_images_position_nonnegative', t.position),
    check('product_images_variants_is_array', sql`jsonb_typeof(${t.variants}) = 'array'`),
    oneOf('product_images_upload_state_valid', t.uploadState, UPLOAD_STATES),
    oneOf('product_images_media_kind_valid', t.mediaKind, MEDIA_KINDS),
    // A video is an original only: no variants, no pending/failed derivation, never the primary image, and only the allowlisted container types.
    check(
      'product_images_video_shape',
      sql`${t.mediaKind} <> 'video' or (${t.variants} = '[]'::jsonb and ${t.uploadState} = 'uploaded' and ${t.isPrimary} = false and ${t.mime} in (${sql.raw(VIDEO_MIMES.map((m) => `'${m}'`).join(', '))}))`,
    ),
  ],
)

export const aiGenerations = pgTable(
  'ai_generations',
  {
    id: id(),
    workspaceId: workspaceId(),
    productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'restrict' }),
    inputHash: text('input_hash').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    promptVersion: text('prompt_version').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    rawResponse: jsonb('raw_response'),
    validatedSuggestions: jsonb('validated_suggestions'),
    usage: jsonb('usage'),
    /** Cost in millionths (1e-6) of the currency: model usage is priced in fractions of a cent, so minor units are too coarse. */
    costMicros: bigint('cost_micros', { mode: 'bigint' }),
    costCurrency: char('cost_currency', { length: 3 }),
    status: text('status').notNull().default('pending'),
    /** An allowlisted snake_case failure code (`AI_FAILURE_CODES`), never provider text. */
    error: text('error'),
    /** Task C04. The product as the generation saw it: `version`, and a hash per suggested field (never a copy of the values). Null on rows written before C04. */
    baseVersion: integer('base_version'),
    baseFields: jsonb('base_fields'),
    /** Task C04: the claim lease. A generation is run by whoever holds the (unexpired) `claim_token`; every result write is conditional on it. */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    claimToken: uuid('claim_token'),
    /** Provider calls started for this row (a bounded retry counter). */
    attempts: integer('attempts').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // One structured call per unchanged input: a second PENDING or SUCCESSFUL row for the same scoped input key is refused, so
    // two workers cannot both claim an input. A failed row releases the key. (A worker moves its pending row to succeeded/failed.)
    uniqueIndex('ai_generations_one_active_per_input')
      .on(t.workspaceId, t.productId, t.inputHash, t.provider, t.model, t.promptVersion, t.schemaVersion)
      .where(sql`${t.status} in ('pending', 'succeeded')`),
    index('ai_generations_product_idx').on(t.productId, t.createdAt),
    oneOf('ai_generations_status_valid', t.status, AI_STATUSES),
    check('ai_generations_success_has_suggestions', sql`${t.status} <> 'succeeded' or ${t.validatedSuggestions} is not null`),
    check('ai_generations_cost_pair', sql`(${t.costMicros} is null) = (${t.costCurrency} is null)`),
    check('ai_generations_cost_currency_format', sql`${t.costCurrency} is null or ${t.costCurrency} ~ '^[A-Z]{3}$'`),
    check('ai_generations_error_is_code', sql`${t.error} is null or ${t.error} ~ '^[a-z][a-z_]{0,40}$'`),
    check('ai_generations_attempts_nonnegative', sql`${t.attempts} >= 0`),
    check('ai_generations_claim_pair', sql`(${t.claimedAt} is null) = (${t.claimToken} is null)`),
    check('ai_generations_cost_nonnegative', sql`${t.costMicros} is null or ${t.costMicros} >= 0`),
  ],
)
