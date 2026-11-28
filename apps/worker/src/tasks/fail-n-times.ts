import type { TaskHandler } from './types.ts'

/** Test aid: throws on attempts 1..failures and succeeds afterwards. No state of its own (the attempt number comes from the queue). */
export const failNTimes: TaskHandler<'system.fail_n_times'> = async (payload, context) => {
  if (context.attempt <= payload.failures) throw new Error(`planned failure ${context.attempt} of ${payload.failures}`)
}
