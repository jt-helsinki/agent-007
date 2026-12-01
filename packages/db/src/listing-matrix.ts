// The listing matrix and the flat listings table (task M04): read-only. One product x one ENABLED marketplace account = one cell. Account
// columns come from `marketplace_accounts` and the manifest copy stored in `capabilities` (never a hardcoded provider list). Everything is
// computed with the pure rules of `@marketplace/domain` (cell state, validation, actions) from rows loaded in batches, so a page of 25
// products and 10 accounts costs a fixed number of queries. Nothing here calls a marketplace; authorisation is the CALLER's job and every
// query is scoped by `workspaceId`.
import { and, asc, count, desc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import {
  approvalStatus, buildListingPayload, cellActions, deriveCellState, desiredDiffers, payloadHash, readAccountCapabilities, requiredFieldsOfCapabilities, validateListingLocally,
  CELL_STATES, LISTING_COMMAND_TYPES, type AccountCapabilities, type ApprovalStatus, type CellAction, type CellState, type ChannelField, type JsonObject, type ListingCommand,
  type ListingDesiredState, type ListingObservedState, type ListingOperationState, type LocalValidation, type MaterialContent, type Money, type RevisionRecord,
} from '@marketplace/domain'
import { ACCOUNT_HEALTH, CHANNEL_FIELDS, effectiveChannelContent } from '@marketplace/domain'
import type { DbOrTx } from './client.ts'
import { orderBy, productConditions, type ListProductsQuery, type ProductRow, type ProductSort } from './products.ts'
import { payloadOfRevision, toMaterialContent } from './listing-commands.ts'
import { openDifferenceIdsByListing } from './reconciliation.ts'
import { listingRevisions, listings, marketplaceAccounts, operationIntents, productImages, products, shippingProfiles } from './schema/index.ts'

export type ListingRow = typeof listings.$inferSelect
export type AccountRow = typeof marketplaceAccounts.$inferSelect

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const MATRIX_MAX_PAGE_SIZE = 50
export const MATRIX_MAX_COLUMNS = 40
/** More enabled accounts than this and the matrix suggests the flat table (the UI decides; the data is the same). */
export const MATRIX_FLAT_SUGGESTED_FROM = 6

// ---------------------------------------------------------------------------------------------------------------------------------
// SQL form of the cell-state rule (`deriveCellState`). Kept in ONE place; a test runs it against the pure function for every combination.

export type CellStateColumns = { present: SQL; desired: SQL; observed: SQL; operation: SQL; externalId: SQL; publishedAt: SQL; publishedRevision: SQL }
export const cellStateSql = (c: CellStateColumns): SQL => sql`(case
  when not ${c.present} then 'not_listed'
  when ${c.observed} = 'sold' then 'sold'
  when ${c.operation} = 'failed' then 'failed'
  when ${c.operation} in ('publishing', 'updating', 'delisting') then ${c.operation}::text
  when ${c.observed} = 'unknown' then (case when ${c.externalId} is null and ${c.publishedAt} is null and ${c.publishedRevision} is null and ${c.desired} = 'inactive' then 'not_listed' else 'unknown' end)
  when ${c.observed} = 'draft' then 'draft'
  when ${c.observed} = 'active' then 'active'
  else 'delisted' end)`

const listingColumns = (alias: string): CellStateColumns => {
  const col = (name: string) => sql.raw(`"${alias}"."${name}"`)
  return { present: sql`${col('id')} is not null`, desired: col('desired_state'), observed: col('observed_state'), operation: col('operation_state'), externalId: col('external_listing_id'), publishedAt: col('published_at'), publishedRevision: col('published_revision_id') }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Filters

export type DriftFilter = 'any' | 'drifted' | 'clean'
export type ListingFilters = {
  /** Only these accounts (ids). */
  accountIds?: readonly string[]
  /** Only accounts of these providers (`marketplace_accounts.provider_key`). */
  providerKeys?: readonly string[]
  /** Product (not listing) filters: the same ones `listProducts` has. */
  statuses?: ListProductsQuery['statuses']
  categories?: ListProductsQuery['categories']
  conditions?: ListProductsQuery['conditions']
  archived?: ListProductsQuery['archived']
  search?: string
  /** A product (matrix) or listing (flat) matches when its cell state on a selected account is one of these. `not_listed` also matches a product with no listing row on a selected account. */
  listingStates?: readonly CellState[]
  drift?: DriftFilter
}
export type MatrixQuery = ListingFilters & { sort?: Extract<ProductSort, 'sku' | 'title' | 'created' | 'updated'>; direction?: 'asc' | 'desc'; page?: number; pageSize?: number }
export type FlatQuery = ListingFilters & { includeDisabledAccounts?: boolean; sort?: 'sku' | 'title' | 'updated' | 'account'; direction?: 'asc' | 'desc'; page?: number; pageSize?: number }

const sqlList = (values: readonly string[]): SQL => sql.join(values.map((v) => sql`${v}`), sql`, `)
const productQuery = (f: ListingFilters): ListProductsQuery => ({
  ...(f.statuses ? { statuses: f.statuses } : {}), ...(f.categories ? { categories: f.categories } : {}), ...(f.conditions ? { conditions: f.conditions } : {}),
  ...(f.archived ? { archived: f.archived } : {}), ...(f.search ? { search: f.search } : {}),
})
const driftSql = (alias: string, drift: DriftFilter | undefined): SQL | undefined =>
  drift === 'drifted' ? sql.raw(`"${alias}"."drift" is true`) : drift === 'clean' ? sql.raw(`coalesce("${alias}"."drift", false) = false`) : undefined
const knownStates = (states: readonly CellState[] | undefined): CellState[] => (states ?? []).filter((s): s is CellState => (CELL_STATES as readonly string[]).includes(s))

/** Account conditions shared by both reads. `null`: the filter can match nothing (an id that is not a UUID). */
function accountConditions(workspaceId: string, f: ListingFilters, includeDisabled: boolean): SQL[] | null {
  const out: SQL[] = [eq(marketplaceAccounts.workspaceId, workspaceId)]
  if (!includeDisabled) out.push(eq(marketplaceAccounts.enabled, true))
  if (f.accountIds) {
    const ids = f.accountIds.filter((id) => UUID.test(id))
    if (ids.length === 0 && f.accountIds.length > 0) return null
    if (f.accountIds.length > 0) out.push(inArray(marketplaceAccounts.id, ids))
  }
  if (f.providerKeys && f.providerKeys.length > 0) out.push(inArray(marketplaceAccounts.providerKey, [...f.providerKeys]))
  return out
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Cells

type IntentRow = typeof operationIntents.$inferSelect
export type LastIntent = { readonly command: ListingCommand; readonly status: string; readonly code: string | null; readonly completedAt: Date | null }
const COMMAND_OF_TYPE = new Map<string, ListingCommand>(Object.entries(LISTING_COMMAND_TYPES).map(([command, type]) => [type, command as ListingCommand]))

export type AccountColumn = {
  readonly id: string
  readonly providerKey: string
  readonly displayName: string
  readonly region: string | null
  readonly environment: string
  readonly health: string
  readonly enabled: boolean
  readonly lastSyncAt: Date | null
  /** The stored manifest copy as read by the core (`known: false` when none is stored). */
  readonly capabilities: AccountCapabilities
  readonly requiredFields: readonly string[]
  /** Which commands the account's adapter can carry out at all (publish: create or relist). */
  readonly supports: { readonly publish: boolean; readonly update: boolean; readonly delist: boolean }
}

export type CellView = {
  readonly productId: string
  readonly accountId: string
  readonly listingId: string | null
  readonly listingVersion: number | null
  readonly state: CellState
  readonly desiredState: ListingDesiredState | null
  readonly desiredDiffers: boolean
  readonly observedState: ListingObservedState | null
  readonly operationState: ListingOperationState | null
  readonly drift: boolean
  /** Task S04: the open reconciliation difference that explains the drift flag (link target of the badge); null when the flag has none (or the cell was built without the lookup). */
  readonly driftDifferenceId: string | null
  /** A fixed code (`stale_revision`, `no_stock_available`...), never provider text; null when none. */
  readonly lastError: string | null
  /** When the remote state was last confirmed (null: never). */
  readonly lastObservedAt: Date | null
  /** The price that would be published: the channel override, else the product's default price. */
  readonly price: Money | null
  readonly priceOverridden: boolean
  /** `offered`: what a publish or update would send now (available stock bounded by the provider maximum); `observed`: what the marketplace last showed. */
  readonly quantity: { readonly offered: number; readonly observed: number | null }
  readonly externalListingId: string | null
  readonly externalUrl: string | null
  readonly publishedAt: Date | null
  readonly overriddenFields: readonly ChannelField[]
  readonly approval: {
    readonly status: ApprovalStatus | 'none'
    readonly revisionId: string | null
    readonly revisionNumber: number | null
    readonly approvedAt: Date | null
    readonly productVersion: number | null
    /** The hash of the payload as it would be built today: send it as `expectedPayloadHash` when approving. */
    readonly currentPayloadHash: string
    /** The approved revision is the one that was last published. */
    readonly isPublished: boolean
  }
  readonly validation: LocalValidation
  readonly lastIntent: LastIntent | null
  readonly actions: readonly CellAction[]
}

type RevisionRow = typeof listingRevisions.$inferSelect
type AccountHealth = (typeof ACCOUNT_HEALTH)[number]

export type CellFacts = {
  readonly product: ProductRow
  readonly content: MaterialContent
  readonly account: AccountRow
  readonly listing: ListingRow | null
  readonly revision: RevisionRow | null
  readonly lastIntent: IntentRow | null
  readonly shippingProfiles: readonly string[] | null
  /** Task S04 (optional: callers that do not show the drift link leave it out). */
  readonly driftDifferenceId?: string | null
}

const FIXED_CODE = /^[a-z][a-z0-9_]{0,59}$/
/** Only a snake_case code reaches the screen; anything else (a legacy free-text error) becomes `unknown_error`. */
export const errorCode = (value: string | null): string | null => (value === null ? null : FIXED_CODE.test(value) ? value : 'unknown_error')

export function accountColumn(account: AccountRow): AccountColumn {
  const capabilities = readAccountCapabilities(account.capabilities)
  const has = (op: string): boolean => capabilities.known && capabilities.operations.includes(op)
  return {
    id: account.id, providerKey: account.providerKey, displayName: account.displayName, region: account.region, environment: account.environment, health: account.health,
    enabled: account.enabled, lastSyncAt: account.lastSyncAt, capabilities, requiredFields: requiredFieldsOfCapabilities(capabilities),
    supports: { publish: has('listing.create') || has('listing.relist'), update: has('listing.update'), delist: has('listing.end') },
  }
}

/** One cell from loaded facts. Pure apart from reading the facts. */
export function buildCell(facts: CellFacts): CellView {
  const { product, content, account, listing, revision } = facts
  const caps = readAccountCapabilities(account.capabilities)
  const overrides = (listing?.overrides ?? {}) as JsonObject
  const available = product.onHand - product.reserved
  const health = account.health as AccountHealth
  const validation = validateListingLocally({ product: { status: product.status, archived: product.archivedAt !== null, available, content }, account: { enabled: account.enabled, health }, caps, overrides, knownShippingProfiles: facts.shippingProfiles })
  const currentHash = payloadHash(buildListingPayload(content, overrides))
  const record: (RevisionRecord & { id: string }) | null = revision
    ? { id: revision.id, productVersion: revision.productVersion, payload: payloadOfRevision(revision.payload), payloadHash: revision.payloadHash, approved: revision.approvedAt !== null }
    : null
  const approval: ApprovalStatus | 'none' = record ? approvalStatus(record, { productVersion: product.version, payloadHash: currentHash }) : 'none'
  const dims = listing && {
    desiredState: listing.desiredState, observedState: listing.observedState, operationState: listing.operationState, externalListingId: listing.externalListingId,
    publishedAt: listing.publishedAt, publishedRevisionId: listing.publishedRevisionId,
  }
  const effective = effectiveChannelContent(content, overrides)
  const lastIntentCommand = facts.lastIntent ? COMMAND_OF_TYPE.get(facts.lastIntent.operationType) : undefined
  const lastIntent: LastIntent | null = facts.lastIntent && lastIntentCommand
    ? { command: lastIntentCommand, status: facts.lastIntent.status, code: errorCode(facts.lastIntent.lastError), completedAt: facts.lastIntent.completedAt }
    : null
  const quantityMax = caps.limits.quantityMax
  return {
    productId: product.id,
    accountId: account.id,
    listingId: listing?.id ?? null,
    listingVersion: listing?.version ?? null,
    state: deriveCellState(dims),
    desiredState: listing?.desiredState ?? null,
    desiredDiffers: desiredDiffers(dims),
    observedState: listing?.observedState ?? null,
    operationState: listing?.operationState ?? null,
    drift: listing?.drift ?? false,
    driftDifferenceId: facts.driftDifferenceId ?? null,
    lastError: errorCode(listing?.lastError ?? null),
    lastObservedAt: listing?.lastObservedAt ?? null,
    price: effective.price,
    priceOverridden: overrides.price !== undefined && overrides.price !== null,
    quantity: { offered: Math.max(0, Math.min(available, quantityMax ?? 1_000_000, 1_000_000)), observed: listing?.observedQuantity ?? null },
    externalListingId: listing?.externalListingId ?? null,
    externalUrl: listing?.externalUrl ?? null,
    publishedAt: listing?.publishedAt ?? null,
    overriddenFields: CHANNEL_FIELDS.filter((f) => overrides[f] !== undefined && overrides[f] !== null),
    approval: {
      status: approval, revisionId: revision?.id ?? null, revisionNumber: revision?.revisionNumber ?? null, approvedAt: revision?.approvedAt ?? null,
      productVersion: revision?.productVersion ?? null, currentPayloadHash: currentHash, isPublished: revision !== null && listing?.publishedRevisionId === revision.id,
    },
    validation,
    lastIntent,
    actions: cellActions({
      listing: listing && dims ? { ...dims, drift: listing.drift, remoteRevision: listing.remoteRevision, externalUrl: listing.externalUrl } : null,
      account: { enabled: account.enabled, overrides, requiredFields: requiredFieldsOfCapabilities(caps), health },
      caps,
      product: { status: product.status, archived: product.archivedAt !== null, version: product.version, available, content },
      revision: record, approval, validation, lastIntent: lastIntent && { command: lastIntent.command, status: lastIntent.status },
    }),
  }
}

export type CellPair = { readonly product: ProductRow; readonly account: AccountRow; readonly listing: ListingRow | null }

/** Loads what the cells need in a fixed number of queries (photos, newest approved revision, newest command intent, shipping profiles) and builds them, in input order. */
export async function loadCells(db: DbOrTx, workspaceId: string, pairs: readonly CellPair[]): Promise<CellView[]> {
  if (pairs.length === 0) return []
  const productIds = [...new Set(pairs.map((p) => p.product.id))]
  const accountIds = [...new Set(pairs.map((p) => p.account.id))]
  const listingIds = pairs.flatMap((p) => (p.listing ? [p.listing.id] : []))

  const imageRows = await db.select({ productId: productImages.productId, id: productImages.id, isPrimary: productImages.isPrimary }).from(productImages)
    .where(and(eq(productImages.workspaceId, workspaceId), inArray(productImages.productId, productIds), eq(productImages.mediaKind, 'image'), eq(productImages.uploadState, 'uploaded')))
    .orderBy(asc(productImages.productId), asc(productImages.position), asc(productImages.id))
  const imagesOf = new Map<string, { id: string; isPrimary: boolean }[]>()
  for (const row of imageRows) (imagesOf.get(row.productId) ?? imagesOf.set(row.productId, []).get(row.productId)!).push({ id: row.id, isPrimary: row.isPrimary })

  const revisionOf = new Map<string, RevisionRow>()
  const intentOf = new Map<string, IntentRow>()
  if (listingIds.length > 0) {
    const revisions = await db.selectDistinctOn([listingRevisions.listingId]).from(listingRevisions)
      .where(and(eq(listingRevisions.workspaceId, workspaceId), inArray(listingRevisions.listingId, listingIds), sql`${listingRevisions.approvedAt} is not null`))
      .orderBy(asc(listingRevisions.listingId), desc(listingRevisions.revisionNumber))
    for (const r of revisions) revisionOf.set(r.listingId, r)
    const intents = await db.selectDistinctOn([operationIntents.listingId]).from(operationIntents)
      .where(and(eq(operationIntents.workspaceId, workspaceId), inArray(operationIntents.listingId, listingIds), inArray(operationIntents.operationType, Object.values(LISTING_COMMAND_TYPES))))
      .orderBy(asc(operationIntents.listingId), desc(operationIntents.createdAt), desc(operationIntents.id))
    for (const i of intents) if (i.listingId) intentOf.set(i.listingId, i)
  }
  const driftOf = pairs.some((p) => p.listing?.drift) ? await openDifferenceIdsByListing(db, workspaceId, listingIds) : new Map<string, string>()
  const profileRows = await db.select({ accountId: shippingProfiles.accountId, id: shippingProfiles.externalProfileId }).from(shippingProfiles)
    .where(and(eq(shippingProfiles.workspaceId, workspaceId), inArray(shippingProfiles.accountId, accountIds)))
  const profilesOf = new Map<string, string[]>()
  for (const row of profileRows) (profilesOf.get(row.accountId) ?? profilesOf.set(row.accountId, []).get(row.accountId)!).push(row.id)

  const contentOf = new Map<string, MaterialContent>()
  for (const pair of pairs) if (!contentOf.has(pair.product.id)) contentOf.set(pair.product.id, toMaterialContent(pair.product, imagesOf.get(pair.product.id) ?? []))
  return pairs.map((pair) =>
    buildCell({
      product: pair.product, content: contentOf.get(pair.product.id)!, account: pair.account, listing: pair.listing,
      revision: pair.listing ? (revisionOf.get(pair.listing.id) ?? null) : null, lastIntent: pair.listing ? (intentOf.get(pair.listing.id) ?? null) : null,
      shippingProfiles: profilesOf.get(pair.account.id) ?? null, driftDifferenceId: pair.listing ? (driftOf.get(pair.listing.id) ?? null) : null,
    }),
  )
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The matrix

export type MatrixProduct = { readonly product: ProductRow; readonly primaryImageId: string | null; readonly imageCount: number }
export type MatrixResult = {
  readonly columns: readonly AccountColumn[]
  readonly rows: readonly { readonly product: MatrixProduct; /** Aligned with `columns`. */ readonly cells: readonly CellView[] }[]
  readonly total: number
  readonly page: number
  readonly pageSize: number
  /** More enabled accounts than the matrix reads well with: show the flat table. */
  readonly flatSuggested: boolean
  /** Listings on DISABLED accounts that are or may be live (active, draft or unknown with a remote id): they have no column, so they are counted here. */
  readonly hiddenLiveListings: number
}

/**
 * The matrix page: account columns (enabled accounts, optionally narrowed by account or provider), products with every filter of the
 * Products list plus listing state and drift on the selected accounts, sorted and paginated in PostgreSQL over the whole workspace.
 * A cell exists for EVERY product x column: no listing row is the state `not_listed`.
 */
export async function readListingMatrix(db: DbOrTx, workspaceId: string, query: MatrixQuery = {}): Promise<MatrixResult> {
  const pageSize = Math.min(Math.max(1, Math.floor(query.pageSize ?? 25)), MATRIX_MAX_PAGE_SIZE)
  const page = Math.max(1, Math.floor(query.page ?? 1))
  const accountWhere = accountConditions(workspaceId, query, false)
  const columnRows = accountWhere
    ? await db.select().from(marketplaceAccounts).where(and(...accountWhere)).orderBy(asc(marketplaceAccounts.providerKey), asc(marketplaceAccounts.displayName), asc(marketplaceAccounts.id)).limit(MATRIX_MAX_COLUMNS)
    : []
  const [hidden] = await db.select({ n: count() }).from(listings).innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, listings.accountId))
    .where(and(eq(listings.workspaceId, workspaceId), eq(marketplaceAccounts.enabled, false), sql`(${listings.observedState} in ('active', 'draft') or (${listings.observedState} = 'unknown' and ${listings.externalListingId} is not null))`))
  const [enabledCount] = await db.select({ n: count() }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, workspaceId), eq(marketplaceAccounts.enabled, true)))
  const base = { flatSuggested: (enabledCount?.n ?? 0) > MATRIX_FLAT_SUGGESTED_FROM, hiddenLiveListings: hidden?.n ?? 0 }
  const columns = columnRows.map(accountColumn)
  if (columnRows.length === 0) return { columns, rows: [], total: 0, page, pageSize, ...base }

  const conditions: (SQL | undefined)[] = [productConditions(workspaceId, productQuery(query))]
  const states = knownStates(query.listingStates)
  if (states.length > 0 || (query.drift && query.drift !== 'any')) {
    const drift = driftSql('l', query.drift)
    conditions.push(sql`exists (
      select 1 from "marketplace_accounts" "a" left join "listings" "l" on "l"."account_id" = "a"."id" and "l"."product_id" = "products"."id"
      where "a"."id" in (${sqlList(columnRows.map((c) => c.id))})
      ${states.length > 0 ? sql`and ${cellStateSql(listingColumns('l'))} in (${sqlList(states)})` : sql``}
      ${drift ? sql`and ${drift}` : sql``})`)
  }
  const where = and(...conditions)
  const [totalRow] = await db.select({ n: count() }).from(products).where(where)
  const sort = query.sort ?? 'sku'
  const productRows = await db.select({
    product: products,
    primaryImageId: sql<string | null>`(select pi.id from product_images pi where pi.product_id = "products"."id" and pi.is_primary limit 1)`,
    imageCount: sql<number>`(select count(*)::int from product_images pi where pi.product_id = "products"."id")`,
  }).from(products).where(where).orderBy(...orderBy(sort, query.direction ?? 'asc')).limit(pageSize).offset((page - 1) * pageSize)

  const productIds = productRows.map((r) => r.product.id)
  const listingRows = productIds.length === 0 ? [] : await db.select().from(listings)
    .where(and(eq(listings.workspaceId, workspaceId), inArray(listings.productId, productIds), inArray(listings.accountId, columnRows.map((c) => c.id))))
  const listingAt = new Map(listingRows.map((l) => [`${l.productId}:${l.accountId}`, l]))
  const pairs: CellPair[] = productRows.flatMap((r) => columnRows.map((account) => ({ product: r.product, account, listing: listingAt.get(`${r.product.id}:${account.id}`) ?? null })))
  const cells = await loadCells(db, workspaceId, pairs)
  return {
    columns,
    rows: productRows.map((r, i) => ({ product: { product: r.product, primaryImageId: r.primaryImageId, imageCount: r.imageCount }, cells: cells.slice(i * columnRows.length, (i + 1) * columnRows.length) })),
    total: totalRow?.n ?? 0,
    page,
    pageSize,
    ...base,
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The flat table: one row per listing

export type FlatRow = { readonly product: MatrixProduct; readonly account: AccountColumn; readonly cell: CellView }
export type FlatResult = { readonly rows: readonly FlatRow[]; readonly total: number; readonly page: number; readonly pageSize: number }

/** One row per LISTING (a product that was never prepared on an account has none), for many accounts. Same filters as the matrix; disabled accounts are hidden unless asked for. */
export async function readFlatListings(db: DbOrTx, workspaceId: string, query: FlatQuery = {}): Promise<FlatResult> {
  const pageSize = Math.min(Math.max(1, Math.floor(query.pageSize ?? 25)), MATRIX_MAX_PAGE_SIZE * 2)
  const page = Math.max(1, Math.floor(query.page ?? 1))
  const accountWhere = accountConditions(workspaceId, query, query.includeDisabledAccounts === true)
  if (!accountWhere) return { rows: [], total: 0, page, pageSize }
  const conditions: (SQL | undefined)[] = [eq(listings.workspaceId, workspaceId), ...accountWhere, productConditions(workspaceId, productQuery(query))]
  const states = knownStates(query.listingStates)
  if (states.length > 0) conditions.push(sql`${cellStateSql({ present: sql`true`, desired: sql`${listings.desiredState}`, observed: sql`${listings.observedState}`, operation: sql`${listings.operationState}`, externalId: sql`${listings.externalListingId}`, publishedAt: sql`${listings.publishedAt}`, publishedRevision: sql`${listings.publishedRevisionId}` })} in (${sqlList(states)})`)
  if (query.drift === 'drifted') conditions.push(eq(listings.drift, true))
  if (query.drift === 'clean') conditions.push(eq(listings.drift, false))
  const where = and(...conditions)
  const from = db.select({ n: count() }).from(listings).innerJoin(products, eq(products.id, listings.productId)).innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, listings.accountId)).where(where)
  const [totalRow] = await from
  const dir = query.direction === 'desc' ? sql`desc` : sql`asc`
  const order: SQL[] =
    query.sort === 'account' ? [sql`${marketplaceAccounts.providerKey} ${dir}`, sql`${marketplaceAccounts.displayName} ${dir}`, sql`length(${products.sku}) asc`, sql`${products.sku} asc`]
    : query.sort === 'title' ? [sql`lower(coalesce(${products.title}, ${products.originalTitle})) ${dir}`]
    : query.sort === 'updated' ? [sql`${listings.updatedAt} ${dir}`]
    : [sql`length(${products.sku}) ${dir}`, sql`${products.sku} ${dir}`, sql`${marketplaceAccounts.providerKey} asc`, sql`${marketplaceAccounts.displayName} asc`]
  const rows = await db.select({
    listing: listings, product: products, account: marketplaceAccounts,
    primaryImageId: sql<string | null>`(select pi.id from product_images pi where pi.product_id = "products"."id" and pi.is_primary limit 1)`,
    imageCount: sql<number>`(select count(*)::int from product_images pi where pi.product_id = "products"."id")`,
  }).from(listings).innerJoin(products, eq(products.id, listings.productId)).innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, listings.accountId))
    .where(where).orderBy(...order, asc(listings.id)).limit(pageSize).offset((page - 1) * pageSize)
  const cells = await loadCells(db, workspaceId, rows.map((r) => ({ product: r.product, account: r.account, listing: r.listing })))
  return {
    rows: rows.map((r, i) => ({ product: { product: r.product, primaryImageId: r.primaryImageId, imageCount: r.imageCount }, account: accountColumn(r.account), cell: cells[i]! })),
    total: totalRow?.n ?? 0,
    page,
    pageSize,
  }
}
