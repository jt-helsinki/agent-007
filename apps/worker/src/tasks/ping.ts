import type { TaskHandler } from './types.ts'

/** Liveness probe: a no-op that still goes through the whole path (enqueue, pickup, ledger). Naturally idempotent. */
export const ping: TaskHandler<'system.ping'> = async (_payload, context) => {
  context.log('ping')
}
