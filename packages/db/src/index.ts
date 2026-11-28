// Public surface of @marketplace/db. Tables, enums and relations, the stock transaction layer (inventory.ts) and the client. The closed
// value lists live in @marketplace/domain (this package imports them; they are not re-exported). The column builders stay internal.
export { getDb, dbFromPool, databaseUrl, schema } from './client.ts'
export type { Db, DbOptions, DbOrTx, Tx } from './client.ts'
export * from './schema/index.ts'
export { applyInventoryMovement, applyInventoryMovements, inventoryLedgerSum, transitionProductStatus, InventoryError } from './inventory.ts'
export type { ApplyMovementInput, InventoryResult, MovementCommand, MovementRow, ProductStock } from './inventory.ts'
export * from './jobs/index.ts'
