import { sql } from 'drizzle-orm'
import { boolean, char, check, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { products } from './catalog.ts'
import { createdAt, currency, currencyCheck, id, minor, nonNegative, oneOf, updatedAt, version, versionCheck, notBlank } from './columns.ts'
import { workspaceId } from './workspace.ts'
import { listings, marketplaceAccounts } from './marketplace.ts'

export const PAYMENT_STATES = ['pending', 'paid', 'partially_refunded', 'refunded', 'failed'] as const
export const CANCELLATION_STATES = ['none', 'requested', 'cancelled'] as const
export const FULFILMENT_STATES = ['unfulfilled', 'shipped', 'delivered', 'returned'] as const
export const MOVEMENT_REASONS = [
  'initial_stock', 'manual_adjustment', 'reservation', 'reservation_release', 'sale', 'cancellation', 'return_restock', 'correction',
] as const
export const FINANCIAL_ENTRY_TYPES = ['revenue', 'fee', 'refund', 'shipping', 'tax', 'adjustment'] as const
export const COMPLETENESS = ['complete', 'estimated', 'incomplete'] as const
export const EVENT_STATUSES = ['received', 'processing', 'processed', 'failed', 'ignored'] as const
export const CONFLICT_STATUSES = ['open', 'resolved', 'dismissed'] as const

/** Incoming webhook/poll/Telegram events. Dedup key: (workspace, source, account, event key); account may be null. */
export const incomingEvents = pgTable(
  'incoming_events',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    source: text('source').notNull(),
    eventKey: text('event_key').notNull(),
    /** Verified payload or a redacted subset; never secrets. */
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    verified: boolean('verified').notNull().default(false),
    status: text('status').notNull().default('received'),
    attempts: integer('attempts').notNull().default(0),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('incoming_events_dedup_unique').on(t.workspaceId, t.source, t.accountId, t.eventKey).nullsNotDistinct(),
    index('incoming_events_workspace_status_idx').on(t.workspaceId, t.status, t.receivedAt),
    index('incoming_events_account_idx').on(t.accountId, t.receivedAt),
    oneOf('incoming_events_status_valid', t.status, EVENT_STATUSES),
    nonNegative('incoming_events_attempts_nonnegative', t.attempts),
    check('incoming_events_payload_is_object', sql`jsonb_typeof(${t.payload}) = 'object'`),
  ],
)

export const syncCursors = pgTable(
  'sync_cursors',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    cursorType: text('cursor_type').notNull(),
    cursorValue: text('cursor_value'),
    overlapSeconds: integer('overlap_seconds').notNull().default(0),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('sync_cursors_account_type_unique').on(t.accountId, t.cursorType),
    versionCheck('sync_cursors', t.version),
    nonNegative('sync_cursors_overlap_nonnegative', t.overlapSeconds),
  ],
)

export const customerOrders = pgTable(
  'customer_orders',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    externalOrderId: text('external_order_id').notNull(),
    orderedAt: timestamp('ordered_at', { withTimezone: true }).notNull(),
    paymentState: text('payment_state').notNull().default('pending'),
    cancellationState: text('cancellation_state').notNull().default('none'),
    fulfilmentState: text('fulfilment_state').notNull().default('unfulfilled'),
    /** Minimal buyer reference only (PII minimisation). */
    buyerRef: text('buyer_ref'),
    totalMinor: minor('total_minor'),
    currency: currency().notNull(),
    externalStatus: text('external_status'),
    externalUpdatedAt: timestamp('external_updated_at', { withTimezone: true }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    sourceEventId: uuid('source_event_id').references(() => incomingEvents.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('customer_orders_account_external_unique').on(t.accountId, t.externalOrderId),
    index('customer_orders_workspace_date_idx').on(t.workspaceId, t.orderedAt),
    index('customer_orders_account_date_idx').on(t.accountId, t.orderedAt),
    versionCheck('customer_orders', t.version),
    currencyCheck('customer_orders_currency_format', t.currency),
    nonNegative('customer_orders_total_nonnegative', t.totalMinor),
    oneOf('customer_orders_payment_state_valid', t.paymentState, PAYMENT_STATES),
    oneOf('customer_orders_cancellation_state_valid', t.cancellationState, CANCELLATION_STATES),
    oneOf('customer_orders_fulfilment_state_valid', t.fulfilmentState, FULFILMENT_STATES),
  ],
)

/** product_id stays null until the line is matched; unmatched orders are preserved. */
export const orderLines = pgTable(
  'order_lines',
  {
    id: id(),
    workspaceId: workspaceId(),
    orderId: uuid('order_id').notNull().references(() => customerOrders.id, { onDelete: 'restrict' }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'restrict' }),
    listingId: uuid('listing_id').references(() => listings.id, { onDelete: 'restrict' }),
    externalLineId: text('external_line_id').notNull(),
    titleSnapshot: text('title_snapshot'),
    /** What the marketplace called the item (its SKU and listing reference), kept next to our own snapshot for matching later. */
    externalSku: text('external_sku'),
    externalListingRef: text('external_listing_ref'),
    // Snapshots at sale time, so reports do not change when the product is edited later.
    skuSnapshot: text('sku_snapshot'),
    categorySnapshot: text('category_snapshot'),
    costSnapshotMinor: minor('cost_snapshot_minor'),
    costSnapshotCurrency: char('cost_snapshot_currency', { length: 3 }),
    quantity: integer('quantity').notNull(),
    unitPriceMinor: minor('unit_price_minor').notNull(),
    currency: currency().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('order_lines_order_external_unique').on(t.orderId, t.externalLineId),
    index('order_lines_product_idx').on(t.productId),
    index('order_lines_workspace_idx').on(t.workspaceId, t.createdAt),
    check('order_lines_quantity_positive', sql`${t.quantity} > 0`),
    nonNegative('order_lines_unit_price_nonnegative', t.unitPriceMinor),
    currencyCheck('order_lines_currency_format', t.currency),
    check('order_lines_cost_snapshot_pair', sql`(${t.costSnapshotMinor} is null) = (${t.costSnapshotCurrency} is null)`),
    check('order_lines_cost_snapshot_currency_format', sql`${t.costSnapshotCurrency} is null or ${t.costSnapshotCurrency} ~ '^[A-Z]{3}$'`),
    nonNegative('order_lines_cost_snapshot_nonnegative', t.costSnapshotMinor),
  ],
)

/**
 * Excess orders are kept, never dropped and never turned into negative stock (R19): the unfulfilled part of a line is a conflict.
 */
export const orderConflicts = pgTable(
  'order_conflicts',
  {
    id: id(),
    workspaceId: workspaceId(),
    orderId: uuid('order_id').notNull().references(() => customerOrders.id, { onDelete: 'restrict' }),
    orderLineId: uuid('order_line_id').notNull().references(() => orderLines.id, { onDelete: 'restrict' }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'restrict' }),
    requestedQuantity: integer('requested_quantity').notNull(),
    allocatedQuantity: integer('allocated_quantity').notNull().default(0),
    unfulfilledQuantity: integer('unfulfilled_quantity').notNull(),
    status: text('status').notNull().default('open'),
    resolutionNote: text('resolution_note'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('order_conflicts_line_unique').on(t.orderLineId),
    index('order_conflicts_workspace_status_idx').on(t.workspaceId, t.status),
    versionCheck('order_conflicts', t.version),
    check('order_conflicts_requested_positive', sql`${t.requestedQuantity} > 0`),
    nonNegative('order_conflicts_allocated_nonnegative', t.allocatedQuantity),
    check('order_conflicts_unfulfilled_positive', sql`${t.unfulfilledQuantity} > 0`),
    check('order_conflicts_quantities_add_up', sql`${t.allocatedQuantity} + ${t.unfulfilledQuantity} = ${t.requestedQuantity}`),
    oneOf('order_conflicts_status_valid', t.status, CONFLICT_STATUSES),
    check('order_conflicts_resolved_has_time', sql`${t.status} = 'open' or ${t.resolvedAt} is not null`),
  ],
)

/**
 * The inventory ledger: immutable (trigger inventory_movements_immutable rejects UPDATE and DELETE). Every change of stock has a
 * reason and an idempotency key. Initial stock and manual adjustments are movements too. ON DELETE RESTRICT everywhere.
 */
export const inventoryMovements = pgTable(
  'inventory_movements',
  {
    id: id(),
    workspaceId: workspaceId(),
    productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'restrict' }),
    onHandDelta: integer('on_hand_delta').notNull().default(0),
    reservedDelta: integer('reserved_delta').notNull().default(0),
    reason: text('reason').notNull(),
    orderLineId: uuid('order_line_id').references(() => orderLines.id, { onDelete: 'restrict' }),
    incomingEventId: uuid('incoming_event_id').references(() => incomingEvents.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('inventory_movements_idempotency_unique').on(t.workspaceId, t.idempotencyKey),
    index('inventory_movements_product_idx').on(t.productId, t.createdAt),
    index('inventory_movements_order_line_idx').on(t.orderLineId),
    index('inventory_movements_incoming_event_idx').on(t.incomingEventId),
    index('inventory_movements_workspace_created_idx').on(t.workspaceId, t.createdAt),
    oneOf('inventory_movements_reason_valid', t.reason, MOVEMENT_REASONS),
    check('inventory_movements_changes_something', sql`${t.onHandDelta} <> 0 or ${t.reservedDelta} <> 0`),
    notBlank('inventory_movements_key_not_blank', t.idempotencyKey),
    check('inventory_movements_sale_has_line', sql`${t.reason} <> 'sale' or ${t.orderLineId} is not null`),
  ],
)

/**
 * Append-only like the ledger (trigger financial_entries_immutable): a correction is a NEW 'adjustment' entry, never an edit.
 * Signed exact amounts; completeness marks estimated or missing figures (N14).
 */
export const financialEntries = pgTable(
  'financial_entries',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id').references(() => customerOrders.id, { onDelete: 'restrict' }),
    orderLineId: uuid('order_line_id').references(() => orderLines.id, { onDelete: 'restrict' }),
    entryType: text('entry_type').notNull(),
    currency: currency().notNull(),
    /** Signed exact amount in minor units (fees and refunds are negative or typed, by the domain rules of task I02). */
    amountMinor: minor('amount_minor').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    source: text('source').notNull(),
    sourceRef: text('source_ref'),
    completeness: text('completeness').notNull().default('complete'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Dedup of imported entries. Entries without a source reference (NULL) are never deduplicated: NULLs are not equal.
    uniqueIndex('financial_entries_source_ref_unique')
      .on(t.workspaceId, t.accountId, t.source, t.sourceRef)
      .where(sql`${t.sourceRef} is not null`),
    index('financial_entries_order_line_idx').on(t.orderLineId),
    index('financial_entries_workspace_date_idx').on(t.workspaceId, t.effectiveAt),
    index('financial_entries_order_idx').on(t.orderId),
    index('financial_entries_account_idx').on(t.accountId, t.effectiveAt),
    currencyCheck('financial_entries_currency_format', t.currency),
    oneOf('financial_entries_type_valid', t.entryType, FINANCIAL_ENTRY_TYPES),
    oneOf('financial_entries_completeness_valid', t.completeness, COMPLETENESS),
  ],
)
