import { failNTimes } from './fail-n-times.ts'
import { ping } from './ping.ts'
import { sleep } from './sleep.ts'
import { telegramFinaliseSubmission } from './telegram-finalise-submission.ts'
import type { TaskHandlers } from './types.ts'

export type { TaskContext, TaskHandler, TaskHandlers } from './types.ts'

/**
 * The registry: catalogue task name (packages/db `TASKS`, which also owns the payload schemas) -> handler. Infrastructure tasks only;
 * marketplace, Telegram and AI tasks arrive with their own tasks. Adding a task = a catalogue entry in packages/db + a handler here.
 */
export const handlers: TaskHandlers = {
  'system.ping': ping,
  'system.fail_n_times': failNTimes,
  'system.sleep': sleep,
  'telegram.finalise_submission': telegramFinaliseSubmission,
}
