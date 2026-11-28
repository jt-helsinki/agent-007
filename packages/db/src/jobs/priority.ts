/**
 * Job priority levels. Graphile Worker runs jobs in ASCENDING numeric order (a smaller number runs first); jobs with equal
 * priority run in `run_at` order. So `critical` overtakes every queued `normal` and `low` job, `normal` overtakes `low`.
 * - critical: delisting and quantity sync after a sale (an oversell is the failure these prevent).
 * - normal:   everything user-facing or time-sensitive (publish, import, Telegram follow-ups).
 * - low:      reports, housekeeping, anything that can wait behind the rest.
 * `job_records.priority` stores the same number, so the ledger sorts the same way as the queue.
 */
export const JOB_PRIORITY = { critical: -10, normal: 0, low: 10 } as const
export type JobPriorityName = keyof typeof JOB_PRIORITY
export const JOB_PRIORITY_NAMES = Object.keys(JOB_PRIORITY) as JobPriorityName[]
