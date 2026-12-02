// Automation centre rules (task OPS01). PURE: no I/O, no clock. What the owner may retry and which fixed code a failed job shows. The database layer
// (`@marketplace/db` automation.ts) loads the facts; this file DECIDES. Nothing here ever carries a payload, a title, a provider message or a chat id.
import { isRetryReasonCode } from './retry-ledger.ts'

/** Why the owner's retry of a job was refused (nothing was changed). Fixed codes; the web layer maps each to a sentence. */
export const JOB_RETRY_REFUSALS = ['not_found', 'not_failed', 'unknown_task', 'no_queue_job', 'job_busy', 'intent_not_open', 'intent_uncertain'] as const
export type JobRetryRefusal = (typeof JOB_RETRY_REFUSALS)[number]

export type JobRetryFacts = {
  /** `job_records.status`. */
  readonly status: string
  /** The task is in the catalogue and is not a test aid. */
  readonly knownTask: boolean
  /** Graphile still holds the job (a permanently failed job keeps its payload; a completed one is deleted). */
  readonly hasQueueJob: boolean
  /** Graphile holds a lock on it (a worker is running it right now). */
  readonly locked: boolean
  /** Status of the operation intent the job carries, or null when it carries none. */
  readonly intentStatus: string | null
}

/**
 * Safe retry: only a `failed` job whose queue row still exists is moved back to the queue, with its OWN payload and correlation id (nothing is enqueued, so
 * a repeat cannot duplicate work). A job that carries an operation intent is retried only while the intent is `pending` or `in_progress`: the handler then
 * re-claims it and applies the intent rules (a possible earlier write is read back first, the same idempotency key is used, a create without native
 * idempotency is never repeated). A `uncertain` intent waits for its reconciliation, a closed one has nothing left to do.
 */
export function jobRetryDecision(facts: JobRetryFacts): { readonly ok: true } | { readonly ok: false; readonly code: JobRetryRefusal } {
  if (facts.status !== 'failed') return { ok: false, code: 'not_failed' }
  if (!facts.knownTask) return { ok: false, code: 'unknown_task' }
  if (!facts.hasQueueJob) return { ok: false, code: 'no_queue_job' }
  if (facts.locked) return { ok: false, code: 'job_busy' }
  if (facts.intentStatus === 'uncertain') return { ok: false, code: 'intent_uncertain' }
  if (facts.intentStatus !== null && facts.intentStatus !== 'pending' && facts.intentStatus !== 'in_progress') return { ok: false, code: 'intent_not_open' }
  return { ok: true }
}

/** Codes a ledger row can show besides the retry vocabulary (written by `reconcileJobLedger`). */
export const JOB_LEDGER_CODES = ['queue_lost', 'queue_adopted', 'queue_exhausted'] as const

/**
 * The fixed code shown for a job's last failure: the latest retry event's reason when there is one, else a code derived from the ledger line's own prefix
 * (`ReconcileLost`, `ReconcileAdopted`), else `handler_error` when there is any error text. The text itself is never returned.
 */
export function jobErrorCode(lastError: string | null, latestRetryReason: string | null): string | null {
  if (latestRetryReason !== null && isRetryReasonCode(latestRetryReason)) return latestRetryReason
  if (lastError === null || lastError === '') return null
  if (lastError.startsWith('ReconcileLost')) return 'queue_lost'
  if (lastError.startsWith('ReconcileAdopted')) return 'queue_adopted'
  return 'handler_error'
}

/** A reason code stored as free-looking text (a file or notification `last_error`, an intent's error) reduced to a code of fixed format, or `unknown`. */
export function fixedCode(text: string | null, max = 64): string | null {
  if (text === null || text === '') return null
  const head = /^[a-z][a-z0-9_]*(?::[a-z][a-z0-9_]*)?/.exec(text)?.[0]
  return head !== undefined && head.length <= max && head === text ? head : 'unknown'
}

/** Filters of the job history. `attention` = failed, or waiting for a retry after a failed attempt. */
export const JOB_VIEWS = ['attention', 'active', 'finished', 'all'] as const
export type JobView = (typeof JOB_VIEWS)[number]

/** The correlation id format the ledger accepts (`enqueueJob`: 1 to 100 characters of A-Z a-z 0-9 . _ : / -). */
export const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,100}$/
