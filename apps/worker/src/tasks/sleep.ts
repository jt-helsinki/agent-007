import { setTimeout as delay } from 'node:timers/promises'
import type { TaskHandler } from './types.ts'

/** Test aid: runs for `ms`, or until the worker asks jobs to stop (then it throws and the job is retried). No side effect. */
export const sleep: TaskHandler<'system.sleep'> = async (payload, context) => {
  context.log(`sleeping ${payload.ms} ms`)
  await delay(payload.ms, undefined, { signal: context.abortSignal })
}
