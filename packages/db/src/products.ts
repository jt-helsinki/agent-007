// The product data layer (task I05): free functions taking a Db or Tx, shared by the web server functions and, later, the Telegram
// and worker code (docs/data-model.md, repository convention). Every function takes the workspace id explicitly and filters by it;
// the web layer gets it from `requireWorkspace` (memberships), never from client input. Every write records ONE audit event on the
// same transaction. Stock is never written here except through `applyInventoryMovement` (initial stock at creation).
//
// Concurrency: `products.version` counts CONTENT edits (docs/data-model.md). `updateProduct` locks the row (SELECT ... FOR UPDATE),
// compares the caller's `expectedVersion` and answers `conflict` with the latest row instead of writing; the UPDATE is also
// version-checked, so a bypassed lock still cannot lose an update. Image add/delete/reorder/primary changes are MATERIAL edits
// (`classifyEdit(['images'])`) and bump the version too, so an editor holding an older version gets a conflict.
import { randomUUID } from 'node:crypto'
import { and, asc, count, eq, getTableColumns, ilike, inArray, isNull, isNotNull, or, sql, type SQL } from 'drizzle-orm'
import {
  classifyEdit, commandMovementKey, money, moneyToJSON,
  type EditClassification, type Money, type ProductStatus, type ReviewStatus,
} from '@marketplace/domain'
import type { DbOrTx } from './client.ts'
import { inTransaction } from './tx.ts'
import { applyInventoryMovement } from './inventory.ts'
import { recordAudit, type AuditActor, type AuditSource } from './audit.ts'
import { products } from './schema/index.ts'

export type ProductRow = typeof products.$inferSelect

export type ProductErrorCode =
  | 'not_found' | 'sku_taken' | 'currency_required' | 'currency_mismatch' | 'stock_rejected'
  | 'too_many_images' | 'image_set_mismatch' | 'image_in_use' | 'video_not_primary' | 'product_listed'

export class ProductError extends Error {
  readonly code: ProductErrorCode
  constructor(code: ProductErrorCode) {
    super(code)
    this.name = 'ProductError'
    this.code = code
  }
}

type PgError = { code?: string; constraint?: string }
// Stryker disable next-line LogicalOperator: the driver error carries the SQLSTATE either directly or in `cause`; the fallback `{}` is never read
export const pgErrorOf = (error: unknown): PgError => ((error as { cause?: PgError }).cause ?? (error as PgError)) ?? {}
/** A row that others still reference was deleted: Postgres 17 reports SQLSTATE 23503, Postgres 18 reports 23001 (restrict_violation) for ON DELETE RESTRICT (task H11). */
export const isRestrictViolation = (error: unknown): boolean => {
  const code = pgErrorOf(error).code
  return code === '23503' || code === '23001'
}

// ---------------------------------------------------------------------------------------------------------------- listing

export const PRODUCT_SORTS = ['created', 'updated', 'sku', 'title', 'price', 'stock'] as const
export type ProductSort = (typeof PRODUCT_SORTS)[number]
export const PRODUCT_MAX_PAGE_SIZE = 100
export const SEARCH_MAX_TOKENS = 8

export type ListProductsQuery = {
  /** Words, all of which must appear (case-insensitive substring) in the SKU, title, original title or keywords. */
  search?: string
  statuses?: readonly ProductStatus[]
  categories?: readonly string[]
  conditions?: readonly string[]
  reviewStatuses?: readonly ReviewStatus[]
  /** Default `exclude`: archived products are hidden. */
  archived?: 'exclude' | 'only' | 'include'
  sort?: ProductSort
  direction?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

export type ProductListItem = ProductRow & { primaryImageId: string | null; imageCount: number }

/** Escapes LIKE metacharacters so a search for `50%_off` is a literal substring search, not a pattern. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`)

export function orderBy(sort: ProductSort, direction: 'asc' | 'desc'): SQL[] {
  const dir = direction === 'asc' ? sql`asc` : sql`desc`
  const key: SQL =
    sort === 'created' ? sql`${products.createdAt} ${dir}`
    : sort === 'updated' ? sql`${products.updatedAt} ${dir}`
    // Natural-ish SKU order for one prefix: P-2 before P-10 (shorter first, then lexicographic).
    : sort === 'sku' ? sql`length(${products.sku}) ${dir}, ${products.sku} ${dir}`
    : sort === 'title' ? sql`lower(coalesce(${products.title}, ${products.originalTitle})) ${dir}`
    : sort === 'price' ? sql`${products.defaultPriceMinor} ${dir} nulls last`
    : sql`(${products.onHand} - ${products.reserved}) ${dir}`
  // The id makes the order total, so pages never repeat or skip a row while the data does not change.
  return [key, sql`${products.id} asc`]
}

/** The WHERE clause of a product search (workspace, archive state, status, category, condition, review status, search words). Shared with the listing matrix (task M04). */
export function productConditions(workspaceId: string, query: ListProductsQuery): SQL | undefined {
  const conditions: (SQL | undefined)[] = [eq(products.workspaceId, workspaceId), isNull(products.deletedAt)]
  const archived = query.archived ?? 'exclude'
  if (archived === 'exclude') conditions.push(isNull(products.archivedAt))
  else if (archived === 'only') conditions.push(isNotNull(products.archivedAt))
  if (query.statuses?.length) conditions.push(inArray(products.status, [...query.statuses]))
  if (query.categories?.length) conditions.push(inArray(products.category, [...query.categories]))
  if (query.conditions?.length) conditions.push(inArray(products.condition, [...query.conditions]))
  if (query.reviewStatuses?.length) conditions.push(inArray(products.reviewStatus, [...query.reviewStatuses]))
  // Stryker disable next-line MethodExpression,Regex: empty tokens are dropped by filter(Boolean) and one space or several give the same words
  const tokens = (query.search ?? '').split(/\s+/).filter(Boolean).slice(0, SEARCH_MAX_TOKENS)
  for (const token of tokens) {
    const pattern = `%${escapeLike(token.slice(0, 100))}%`
    conditions.push(
      or(
        ilike(products.sku, pattern), ilike(products.title, pattern), ilike(products.originalTitle, pattern),
        sql`array_to_string(${products.keywords}, ' ') ilike ${pattern}`,
      ),
    )
  }
  return and(...conditions)
}

/**
 * Server-side search, filters, sort and offset pagination over the WHOLE workspace, with the total number of matching rows.
 * Ordering is total (sort key, then id), so consecutive pages are disjoint and complete. `pageSize` is capped at 100.
 */
export async function listProducts(db: DbOrTx, workspaceId: string, query: ListProductsQuery = {}) {
  const pageSize = Math.min(Math.max(1, Math.floor(query.pageSize ?? 25)), PRODUCT_MAX_PAGE_SIZE)
  const page = Math.max(1, Math.floor(query.page ?? 1))
  const where = productConditions(workspaceId, query)
  const [totalRow] = await db.select({ n: count() }).from(products).where(where)
  const rows = await db
    // The subqueries name the outer table explicitly: drizzle omits the table qualifier in a single-table select.
    .select({
      product: getTableColumns(products),
      primaryImageId: sql<string | null>`(select pi.id from product_images pi where pi.product_id = "products"."id" and pi.is_primary limit 1)`,
      imageCount: sql<number>`(select count(*)::int from product_images pi where pi.product_id = "products"."id")`,
    })
    .from(products)
    .where(where)
    .orderBy(...orderBy(query.sort ?? 'created', query.direction ?? 'desc'))
    .limit(pageSize)
    .offset((page - 1) * pageSize)
  return {
    items: rows.map((r): ProductListItem => ({ ...r.product, primaryImageId: r.primaryImageId, imageCount: r.imageCount })),
    // Stryker disable next-line OptionalChaining: a count query always returns one row
    total: totalRow?.n ?? 0,
    page,
    pageSize,
  }
}

/** Distinct non-empty categories and conditions of the workspace's products (filter choices). */
export async function listProductFacets(db: DbOrTx, workspaceId: string) {
  const categories = await db.selectDistinct({ v: products.category }).from(products)
    .where(and(eq(products.workspaceId, workspaceId), isNull(products.deletedAt), isNotNull(products.category))).orderBy(asc(products.category))
  const conditionRows = await db.selectDistinct({ v: products.condition }).from(products)
    .where(and(eq(products.workspaceId, workspaceId), isNull(products.deletedAt), isNotNull(products.condition))).orderBy(asc(products.condition))
  return { categories: categories.map((r) => r.v!), conditions: conditionRows.map((r) => r.v!) }
}

export async function getProduct(db: DbOrTx, workspaceId: string, id: string): Promise<ProductRow | null> {
  const [row] = await db.select().from(products).where(and(eq(products.id, id), eq(products.workspaceId, workspaceId), isNull(products.deletedAt)))
  return row ?? null
}

// ----------------------------------------------------------------------------------------------------------------- create

/** SKUs are `P-<n>` from a per-workspace counter in `settings` (key below). */
export const SKU_PREFIX = 'P-'
export const SKU_SEQUENCE_KEY = 'product.sku_sequence'

/**
 * The next free generated SKU. One atomic upsert on the settings row increments the counter and takes its row lock, so two
 * concurrent creators are serialised until the first commits (no duplicate, and a rolled-back create gives the number back).
 * A number whose SKU a user already chose by hand (`P-5` typed in) is skipped.
 */
export async function nextSku(tx: DbOrTx, workspaceId: string): Promise<string> {
  // Stryker disable next-line EqualityOperator,UpdateOperator: the loop exits through its return long before the bound (a free SKU is found at once)
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await tx.execute<{ last: string }>(sql`
      insert into settings (workspace_id, key, value) values (${workspaceId}, ${SKU_SEQUENCE_KEY}, '{"last": 1}'::jsonb)
      on conflict (workspace_id, key) do update
        set value = jsonb_build_object('last', (settings.value ->> 'last')::bigint + 1), version = settings.version + 1
      returning (value ->> 'last') as last`)
    const sku = `${SKU_PREFIX}${result.rows[0]!.last}`
    // Stryker disable next-line ObjectLiteral: selecting every column instead of the id gives the same presence test
    const [taken] = await tx.select({ id: products.id }).from(products).where(and(eq(products.workspaceId, workspaceId), eq(products.sku, sku)))
    if (!taken) return sku
  }
  // Stryker disable next-line StringLiteral: only after 100 consecutive taken SKUs
  throw new Error('could not find a free SKU')
}
type CreateProductBase = {
  workspaceId: string
  correlationId?: string
  source?: AuditSource
  /** Optional hand-chosen SKU; generated when absent. */
  sku?: string
  originalTitle: string
  title?: string | null
  description?: string | null
  keywords?: readonly string[]
  category?: string | null
  condition?: string | null
  attributes?: Record<string, unknown>
  cost?: Money | null
  defaultPrice?: Money | null
  /** Falls back to the prices' currency, then to the workspace default; one of them must exist. */
  currency?: string
  workspaceDefaultCurrency?: string | null
  location?: string | null
  /** Enters through the inventory ledger as an `initial_stock` movement. */
  initialStock?: number
}

/** Exactly one of `actorUserId` (the signed-in user) or `actor` (`{ type: 'worker' }`, for a product created from Telegram; never from client input). */
export type CreateProductInput = CreateProductBase & ({ actorUserId: string; actor?: never } | { actor: AuditActor; actorUserId?: never })

/** The currency a product is created or edited with: every given money amount must be in it. */
function effectiveCurrency(input: { currency?: string; cost?: Money | null; defaultPrice?: Money | null; fallback?: string | null }): string {
  const currency = input.currency ?? input.defaultPrice?.currency ?? input.cost?.currency ?? input.fallback ?? undefined
  if (!currency) throw new ProductError('currency_required')
  for (const amount of [input.cost, input.defaultPrice]) if (amount && amount.currency !== currency) throw new ProductError('currency_mismatch')
  return currency
}

/** Key-order-independent JSON text for equality only (unlike the domain's canonicalJson it accepts floats already stored in attributes). */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    // Stryker disable next-line all: key order only: the sorting makes equal objects compare equal, and no comparator variant can make unequal ones equal or reorder equal keys (keys are unique)
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v)
}

function createActor(input: { actorUserId?: string; actor?: AuditActor }): AuditActor {
  if (input.actor) return input.actor
  // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression: unreachable for typed callers (the input type requires one of the two)
  if (!input.actorUserId) throw new Error('createProduct needs actorUserId or actor') // unreachable for typed callers
  return { type: 'user', userId: input.actorUserId }
}

const jsonOf = (value: Money | null) => (value ? moneyToJSON(value) : null)

/**
 * Creates an UNLISTED product (status from the state machine's initial state, review status `draft`), its initial stock movement
 * and the audit event, in one transaction. A new product has no status history, so UNLISTED is the only legal start state.
 */
export async function createProduct(db: DbOrTx, input: CreateProductInput): Promise<ProductRow> {
  const currency = effectiveCurrency({ ...input, fallback: input.workspaceDefaultCurrency })
  const initialStock = input.initialStock ?? 0
  return inTransaction(db, async (tx) => {
    const sku = input.sku ?? (await nextSku(tx, input.workspaceId))
    // Stryker disable next-line BlockStatement,ConditionalExpression: an optimisation: a duplicate typed SKU is also refused by the unique index (products_workspace_sku_unique), which the catch below turns into the same sku_taken
    if (input.sku) {
      // Stryker disable next-line ObjectLiteral: see the optimisation above
      const [taken] = await tx.select({ id: products.id }).from(products).where(and(eq(products.workspaceId, input.workspaceId), eq(products.sku, sku)))
      // Stryker disable next-line ConditionalExpression: see the optimisation above
      if (taken) throw new ProductError('sku_taken')
    }
    const id = randomUUID()
    // Stryker disable BlockStatement,ConditionalExpression,LogicalOperator,EqualityOperator,StringLiteral: reachable only when two creators race with the same typed SKU (the pre-check above answers every sequential duplicate)
    try {
      await tx.insert(products).values({
        id, workspaceId: input.workspaceId, sku, originalTitle: input.originalTitle, title: input.title ?? null,
        description: input.description ?? null, keywords: [...(input.keywords ?? [])], category: input.category ?? null,
        condition: input.condition ?? null, attributes: input.attributes ?? {}, costMinor: input.cost?.minor ?? null,
        defaultPriceMinor: input.defaultPrice?.minor ?? null, currency, location: input.location ?? null, status: 'UNLISTED', reviewStatus: 'draft',
      })
    } catch (error) {
      const e = pgErrorOf(error)
      if (e.code === '23505' && e.constraint === 'products_workspace_sku_unique') throw new ProductError('sku_taken')
      throw error
    }
    // Stryker restore BlockStatement,ConditionalExpression,LogicalOperator,EqualityOperator,StringLiteral
    if (initialStock > 0) {
      const result = await applyInventoryMovement(tx, {
        workspaceId: input.workspaceId, productId: id, movement: { reason: 'initial_stock', quantity: initialStock },
        idempotencyKey: commandMovementKey({ reason: 'initial_stock', clientKey: id }),
      })
      // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression: an initial_stock movement of a positive quantity on a new product is always applied, so this guard cannot fire
      if (result.status !== 'applied') throw new ProductError('stock_rejected')
    }
    const created = (await getProduct(tx, input.workspaceId, id))!
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: createActor(input), source: input.source, action: 'product.create', targetType: 'product', targetId: id,
      correlationId: input.correlationId,
      change: {
        sku, originalTitle: created.originalTitle, title: created.title, description: created.description, keywords: created.keywords,
        category: created.category, condition: created.condition, attributes: created.attributes, cost: jsonOf(input.cost ?? null),
        defaultPrice: jsonOf(input.defaultPrice ?? null), currency, location: created.location, initialStock, status: created.status,
      },
    })
    return created
  })
}

// ----------------------------------------------------------------------------------------------------------------- update

export type ProductPatch = {
  originalTitle?: string
  title?: string | null
  description?: string | null
  keywords?: readonly string[]
  category?: string | null
  condition?: string | null
  attributes?: Record<string, unknown>
  cost?: Money | null
  defaultPrice?: Money | null
  currency?: string
  location?: string | null
}

export const PATCH_FIELDS = [
  'originalTitle', 'title', 'description', 'keywords', 'category', 'condition', 'attributes', 'cost', 'defaultPrice', 'currency', 'location',
] as const
export type PatchField = (typeof PATCH_FIELDS)[number]

/** Names in the domain's edit classification (`MATERIAL_FIELDS`, `NON_MATERIAL_CONTENT_FIELDS`). */
const DOMAIN_FIELD: Record<PatchField, string> = {
  originalTitle: 'originalTitle', title: 'title', description: 'description', keywords: 'keywords', category: 'category',
  condition: 'condition', attributes: 'attributes', cost: 'cost', defaultPrice: 'price', currency: 'currency', location: 'location',
}

export type UpdateProductInput = {
  workspaceId: string
  actorUserId: string
  correlationId?: string
  source?: AuditSource
  id: string
  /** The `version` the editor loaded. */
  expectedVersion: number
  patch: ProductPatch
}

export type UpdateProductResult =
  | { kind: 'updated'; product: ProductRow; changedFields: PatchField[]; classification: EditClassification }
  | { kind: 'unchanged'; product: ProductRow }
  | { kind: 'conflict'; latest: ProductRow }

type FieldValue = string | string[] | Record<string, unknown> | { minor: string; currency: string } | null

function currentValue(row: ProductRow, field: PatchField): FieldValue {
  switch (field) {
    case 'cost': return row.costMinor === null ? null : moneyToJSON(money(row.costMinor, row.currency))
    case 'defaultPrice': return row.defaultPriceMinor === null ? null : moneyToJSON(money(row.defaultPriceMinor, row.currency))
    default: return row[field] as FieldValue
  }
}

/**
 * Version-checked update (R08): locks the row, compares `expectedVersion`, applies only the fields that actually differ, bumps
 * `version` once and writes one audit event with each changed field's before and after, all in one transaction. A version
 * mismatch changes nothing and returns the latest row. A patch that changes nothing writes nothing (not even a version).
 * The currency may change only when every money amount of the resulting product is given in it (no silent reinterpretation).
 */
export async function updateProduct(db: DbOrTx, input: UpdateProductInput): Promise<UpdateProductResult> {
  return inTransaction(db, async (tx) => {
    const [row] = await tx.select().from(products).where(and(eq(products.id, input.id), eq(products.workspaceId, input.workspaceId))).for('update')
    if (!row) throw new ProductError('not_found')
    // Stryker disable next-line ConditionalExpression: also caught by the version condition of the UPDATE below, which answers the same conflict with the same latest row
    if (row.version !== input.expectedVersion) return { kind: 'conflict', latest: row }

    const patch = input.patch
    const currency = patch.currency ?? row.currency
    const cost = patch.cost !== undefined ? patch.cost : row.costMinor === null ? null : money(row.costMinor, row.currency)
    const defaultPrice = patch.defaultPrice !== undefined ? patch.defaultPrice : row.defaultPriceMinor === null ? null : money(row.defaultPriceMinor, row.currency)
    for (const amount of [cost, defaultPrice]) if (amount && amount.currency !== currency) throw new ProductError('currency_mismatch')

    const next: Record<PatchField, FieldValue> = {
      originalTitle: patch.originalTitle ?? row.originalTitle,
      title: patch.title !== undefined ? patch.title : row.title,
      description: patch.description !== undefined ? patch.description : row.description,
      keywords: patch.keywords !== undefined ? [...patch.keywords] : row.keywords,
      category: patch.category !== undefined ? patch.category : row.category,
      condition: patch.condition !== undefined ? patch.condition : row.condition,
      attributes: patch.attributes !== undefined ? patch.attributes : (row.attributes as Record<string, unknown>),
      cost: jsonOf(cost), defaultPrice: jsonOf(defaultPrice), currency, location: patch.location !== undefined ? patch.location : row.location,
    }
    const changedFields: PatchField[] = []
    const fields: Record<string, { from: FieldValue; to: FieldValue }> = {}
    for (const field of PATCH_FIELDS) {
      const before = currentValue(row, field)
      if (stableJson(before) === stableJson(next[field])) continue
      changedFields.push(field)
      fields[field] = { from: before, to: next[field] }
    }
    if (changedFields.length === 0) return { kind: 'unchanged', product: row }

    const classification = classifyEdit([...new Set(changedFields.map((f) => DOMAIN_FIELD[f]))])
    // Stryker disable next-line ConditionalExpression: writing the unchanged money columns again stores the same values
    const moneyChanged = changedFields.some((f) => f === 'cost' || f === 'defaultPrice' || f === 'currency')
    const updated = await tx
      .update(products)
      .set({
        ...(changedFields.includes('originalTitle') ? { originalTitle: next.originalTitle as string } : {}),
        ...(changedFields.includes('title') ? { title: next.title as string | null } : {}),
        ...(changedFields.includes('description') ? { description: next.description as string | null } : {}),
        ...(changedFields.includes('keywords') ? { keywords: next.keywords as string[] } : {}),
        ...(changedFields.includes('category') ? { category: next.category as string | null } : {}),
        ...(changedFields.includes('condition') ? { condition: next.condition as string | null } : {}),
        ...(changedFields.includes('attributes') ? { attributes: next.attributes as Record<string, unknown> } : {}),
        ...(changedFields.includes('location') ? { location: next.location as string | null } : {}),
        ...(moneyChanged ? { costMinor: cost?.minor ?? null, defaultPriceMinor: defaultPrice?.minor ?? null, currency } : {}),
        version: sql`${products.version} + 1`,
      })
      .where(and(eq(products.id, input.id), eq(products.workspaceId, input.workspaceId), eq(products.version, input.expectedVersion)))
      .returning()
    const product = updated[0]
    // Stryker disable next-line ConditionalExpression,ObjectLiteral,StringLiteral,LogicalOperator: only reachable by a concurrent writer, which the row lock taken above already excludes
    if (!product) return { kind: 'conflict', latest: (await getProduct(tx, input.workspaceId, input.id)) ?? row }

    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: input.source, action: 'product.update', targetType: 'product', targetId: input.id,
      correlationId: input.correlationId,
      change: { fields, versionFrom: row.version, versionTo: product.version, editKind: classification.kind, invalidatesApproval: classification.invalidatesApproval },
    })
    return { kind: 'updated', product, changedFields, classification }
  })
}

