// The closed list of adapter operations. The capability manifest lists the operations a provider supports; the core refuses
// everything else with `unsupported_capability` BEFORE calling the adapter (see `callOperation`), and the UI disables it.
export const ADAPTER_OPERATIONS = [
  'auth.begin',
  'auth.complete',
  'auth.refresh',
  'auth.health',
  'listing.validate',
  'taxonomy.search_categories',
  'taxonomy.get_category',
  'taxonomy.get_attributes',
  'taxonomy.get_conditions',
  'taxonomy.get_policies',
  'listing.create',
  'listing.update',
  'listing.end',
  'listing.relist',
  'listing.get',
  /** Enumerates the account's remote listings (paged; task S04 reconciliation: orphan detection). */
  'listing.list',
  'listing.set_price',
  'listing.set_quantity',
  'orders.list',
  'orders.get',
  'reconcile.listings',
  'reconcile.orders',
] as const
export type AdapterOperation = (typeof ADAPTER_OPERATIONS)[number]

/** Operations that change remote state: a failure after the request left may have been applied (outcome unknown). */
export const WRITE_OPERATIONS = ['listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.set_price', 'listing.set_quantity'] as const satisfies readonly AdapterOperation[]
export const isWriteOperation = (op: AdapterOperation): boolean => (WRITE_OPERATIONS as readonly string[]).includes(op)

/** Operation to adapter method name. */
export const OPERATION_METHODS = {
  'auth.begin': 'beginAuth',
  'auth.complete': 'completeAuth',
  'auth.refresh': 'refreshAuth',
  'auth.health': 'checkHealth',
  'listing.validate': 'validateListing',
  'taxonomy.search_categories': 'searchCategories',
  'taxonomy.get_category': 'getCategory',
  'taxonomy.get_attributes': 'getCategoryAttributes',
  'taxonomy.get_conditions': 'getConditions',
  'taxonomy.get_policies': 'getPolicies',
  'listing.create': 'createListing',
  'listing.update': 'updateListing',
  'listing.end': 'endListing',
  'listing.relist': 'relistListing',
  'listing.get': 'getListing',
  'listing.list': 'listListings',
  'listing.set_price': 'setPrice',
  'listing.set_quantity': 'setQuantity',
  'orders.list': 'listOrders',
  'orders.get': 'getOrder',
  'reconcile.listings': 'reconcileListings',
  'reconcile.orders': 'reconcileOrders',
} as const satisfies Record<AdapterOperation, string>
export type OperationMethod = (typeof OPERATION_METHODS)[AdapterOperation]

export const isAdapterOperation = (value: unknown): value is AdapterOperation =>
  typeof value === 'string' && (ADAPTER_OPERATIONS as readonly string[]).includes(value)
