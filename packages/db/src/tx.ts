import { isRetryableDbError } from '@marketplace/domain'
import type { Db, DbOrTx } from './client.ts'

/**
 * Runs `fn` in a transaction: a new one on a `Db`, a SAVEPOINT on a caller's `Tx` (a failure here undoes only this call, and the
 * caller's later error undoes it too). Lets every write function compose into a larger transaction (create + add image + audit).
 */
export const inTransaction = <T>(executor: DbOrTx, fn: (tx: DbOrTx) => Promise<T>): Promise<T> => (executor as Db).transaction((tx) => fn(tx))


/**
 * Runs `fn` again from the start when PostgreSQL reports a deadlock (40P01) or a serialisation failure (40001): the victim's whole transaction was rolled back, so repeating
 * it is safe as long as it is idempotent (every stock and sale path is, by idempotency key). Other errors, and the last failed try, propagate. Call it around the OUTERMOST
 * transaction, never inside one (a retry inside a transaction that is already aborted cannot work). `runCommitSale` uses it; so can any other stock writer (task S06).
 */
export async function withDeadlockRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= attempts || !isRetryableDbError(error)) throw error
    }
  }
}
