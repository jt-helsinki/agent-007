import type { Db, DbOrTx } from './client.ts'

/**
 * Runs `fn` in a transaction: a new one on a `Db`, a SAVEPOINT on a caller's `Tx` (a failure here undoes only this call, and the
 * caller's later error undoes it too). Lets every write function compose into a larger transaction (create + add image + audit).
 */
export const inTransaction = <T>(executor: DbOrTx, fn: (tx: DbOrTx) => Promise<T>): Promise<T> => (executor as Db).transaction((tx) => fn(tx))
