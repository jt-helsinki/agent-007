// Public wording for every code the automation DTOs carry (docs/ui-data-contract.md *Automation centre*, task OPS01). The server sends codes only, never provider text, a
// payload or an error message; each code has a label or a sentence here, a test fails when a code list grows without one, and a value this build does not know reads as
// NOT CONFIRMED (a warning), never a quiet gray and never the raw code. Lookups use `Object.hasOwn`, so `constructor` or `__proto__` cannot resolve to an inherited property.
import { AlertCircle, AlertTriangle, Bell01, CheckCircle, Clock, HelpCircle, Minus, RefreshCw01, XCircle } from '@untitledui/icons'
import type { FC } from 'react'
import type { JobDto } from '@/server/automation-dto'

export type Tone = 'gray' | 'brand' | 'success' | 'warning' | 'error'
export type Display = { label: string; tone: Tone; icon: FC<{ className?: string }>; note?: string }

const own = <T,>(table: Record<string, T>, key: string | null | undefined): T | undefined => (key !== null && key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined)
const NOT_CONFIRMED = (label: string): Display => ({ label, tone: 'warning', icon: HelpCircle, note: 'This screen does not recognise this value. Treat it as not confirmed.' })

export const JOB_TYPE_LABEL: Record<string, string> = {
  'system.ping': 'Self check',
  'telegram.finalise_submission': 'Build a product from Telegram photos',
  'media.download_file': 'Download a Telegram photo',
  'media.derive_image': 'Prepare photo sizes',
  'storage.sweep_tmp': 'Clean temporary files',
  'storage.report_orphans': 'Check for unused files',
  'storage.delete_orphans': 'Delete unused files',
  'reports.generate_export': 'Prepare a report export',
  'reports.sweep_exports': 'Remove expired report exports',
  'reports.run_schedules': 'Start scheduled reports',
  'notifications.send': 'Send an alert',
  'ai.generate_suggestions': 'Write AI suggestions',
  'listing.publish': 'Publish a listing',
  'listing.update': 'Update a listing',
  'listing.delist': 'Remove a listing',
  'listing.sync_quantity': 'Sync a stock quantity',
  'listing.sync_pending_quantities': 'Queue pending stock syncs',
  'listing.reconcile_uncertain': 'Check uncertain marketplace changes',
  'account.refresh_credential': 'Refresh a marketplace sign-in',
  'account.check_health': 'Check a marketplace connection',
  'account.maintenance': 'Marketplace account upkeep',
  'orders.poll_account': 'Read new orders',
  'orders.schedule': 'Schedule order reading',
  'listing.reconcile_account': 'Compare listings with the marketplace',
  'listing.reconcile_schedule': 'Schedule listing comparison',
}
export const jobTypeLabel = (type: string): string => own(JOB_TYPE_LABEL, type) ?? 'Task not recognised'

export const JOB_STATUS_DISPLAY: Record<string, Display> = {
  queued: { label: 'Waiting', tone: 'gray', icon: Clock },
  running: { label: 'Running', tone: 'brand', icon: RefreshCw01 },
  succeeded: { label: 'Done', tone: 'success', icon: CheckCircle },
  failed: { label: 'Failed', tone: 'error', icon: XCircle, note: 'It ran out of attempts or cannot succeed as it is.' },
  cancelled: { label: 'Cancelled', tone: 'gray', icon: Minus },
}
/** A waiting job that already failed an attempt is "Retrying": it will run again by itself. */
export function jobDisplay(job: Pick<JobDto, 'status' | 'attempts'>): Display {
  if (job.status === 'queued' && job.attempts > 0) return { label: 'Retrying', tone: 'warning', icon: RefreshCw01, note: 'An attempt failed; it will run again by itself.' }
  return own(JOB_STATUS_DISPLAY, job.status) ?? NOT_CONFIRMED('Status not confirmed')
}

/** The sentence for a fixed failure code (the retry vocabulary of the worker plus the three codes of the job ledger). */
export const REASON_TEXT: Record<string, string> = {
  auth_expired: 'The marketplace sign-in expired.',
  rate_limited: 'The marketplace asked us to slow down.',
  validation_rejected: 'The marketplace rejected the data it was sent.',
  not_found: 'The marketplace could not find the item.',
  conflict: 'The marketplace reported a conflict.',
  stale_revision: 'The listing changed on the marketplace after it was last read, so nothing was overwritten.',
  duplicate: 'The marketplace says this already exists.',
  timeout_after_write: 'The marketplace did not answer after a write. The result is checked before anything is repeated.',
  unavailable: 'The marketplace was not available.',
  unsupported_capability: 'This marketplace does not support that action.',
  internal: 'An internal error stopped it.',
  handler_error: 'The task failed. Details are not kept on this screen.',
  timeout: 'It took too long and was stopped.',
  aborted: 'It was stopped before it finished.',
  db_deadlock: 'The database was busy; it is tried again.',
  db_serialization: 'The database was busy; it is tried again.',
  db_error: 'A database error stopped it.',
  vault_unavailable: 'The stored marketplace credentials could not be used.',
  provider_error: 'The marketplace answered with an error.',
  busy: 'The system was busy.',
  unknown_task: 'The worker does not know this kind of task.',
  invalid_payload: 'The task input was not valid.',
  non_retryable: 'It cannot succeed as it is, so it was not tried again.',
  reconcile_not_applied: 'A check against the marketplace could not be applied.',
  reconcile_failed: 'A check against the marketplace failed.',
  sync_waiting: 'It is waiting for an earlier sync to finish.',
  queue_lost: 'The task disappeared from the queue before it finished.',
  queue_adopted: 'The queue held a task that had not been recorded.',
  queue_exhausted: 'The task used all its attempts.',
}
export const reasonText = (code: string | null | undefined): string => own(REASON_TEXT, code) ?? 'This screen does not recognise the reason. Treat it as not confirmed.'
export const hasReasonText = (code: string | null | undefined): boolean => own(REASON_TEXT, code) !== undefined

export const OUTCOME_LABEL: Record<string, Display> = {
  retry_scheduled: { label: 'Will retry', tone: 'warning', icon: RefreshCw01 },
  deferred: { label: 'Waiting for the marketplace', tone: 'gray', icon: Clock },
  exhausted: { label: 'Gave up', tone: 'error', icon: XCircle },
  non_retryable: { label: 'Cannot succeed', tone: 'error', icon: XCircle },
}
export const outcomeDisplay = (outcome: string): Display => own(OUTCOME_LABEL, outcome) ?? NOT_CONFIRMED('Outcome not confirmed')

/** Why a retry is not offered. */
export const RETRY_REFUSAL_TEXT: Record<string, string> = {
  not_found: 'This task is no longer recorded.',
  not_failed: 'It is not failed (it may already be retrying).',
  unknown_task: 'This kind of task cannot be retried from here.',
  no_queue_job: 'The task is gone from the queue and its input was not kept, so it cannot be repeated from here. Start it again from the screen that created it, or run "Check the job record".',
  job_busy: 'A worker is running it right now.',
  intent_not_open: 'The change it carried is already closed, so there is nothing left to retry. Start a new change from the listing if you still want it.',
  intent_uncertain: 'The marketplace change it carried has an outcome that is not confirmed. It is checked first, and it is never repeated blindly.',
}
export const retryRefusalText = (code: string): string => own(RETRY_REFUSAL_TEXT, code) ?? 'It cannot be retried from here.'

export const INTENT_STATUS_DISPLAY: Record<string, Display> = {
  pending: { label: 'Waiting', tone: 'gray', icon: Clock },
  in_progress: { label: 'In progress', tone: 'brand', icon: RefreshCw01 },
  succeeded: { label: 'Done', tone: 'success', icon: CheckCircle },
  failed: { label: 'Failed', tone: 'error', icon: XCircle },
  uncertain: { label: 'Outcome not confirmed', tone: 'warning', icon: HelpCircle, note: 'The marketplace may or may not have applied it. It is checked before anything is repeated.' },
  cancelled: { label: 'Cancelled', tone: 'gray', icon: Minus },
}
export const intentDisplay = (status: string): Display => own(INTENT_STATUS_DISPLAY, status) ?? NOT_CONFIRMED('Change not confirmed')
export const INTENT_TYPE_LABEL: Record<string, string> = { 'listing.publish': 'Publish a listing', 'listing.update': 'Update a listing', 'listing.delist': 'Remove a listing', 'listing.set_quantity': 'Set the stock quantity' }
export const intentTypeLabel = (type: string): string => own(INTENT_TYPE_LABEL, type) ?? 'Marketplace change'

export const ALERT_KIND_LABEL: Record<string, string> = {
  product_received: 'A product was received',
  ai_ready: 'AI suggestions are ready',
  ai_failed: 'AI suggestions failed',
  needs_title: 'A product needs a title',
  late_needs_confirmation: 'A late photo needs your decision',
  order_conflict: 'Two sales for one unit',
  listing_withdrawn: 'A listing was withdrawn',
  sync_stale: 'Sales monitoring is behind',
  report_ready: 'A scheduled report is ready',
}
export const alertKindLabel = (kind: string): string => own(ALERT_KIND_LABEL, kind) ?? 'Alert not recognised'

export const DELIVERY_DISPLAY: Record<string, Display> = {
  pending: { label: 'Waiting to send', tone: 'gray', icon: Clock },
  sent: { label: 'Sent', tone: 'success', icon: CheckCircle },
  failed: { label: 'Not sent', tone: 'error', icon: XCircle, note: 'Sending failed. You can send it again.' },
  suppressed: { label: 'Held back', tone: 'warning', icon: Bell01, note: 'Telegram alerts were off or had no chat when this was due. You can send it again once they are on.' },
}
export const deliveryDisplay = (state: string): Display => own(DELIVERY_DISPLAY, state) ?? NOT_CONFIRMED('Delivery not confirmed')

export const SEVERITY_LABEL: Record<string, string> = { info: 'Information', warning: 'Warning', critical: 'Critical' }
export const severityLabel = (s: string): string => own(SEVERITY_LABEL, s) ?? 'Severity not confirmed'

/** Fixed `telegram_files.last_error` codes of the file-error vocabulary and the download job (docs/storage.md, docs/telegram-grouping.md). */
export const FILE_REASON_TEXT: Record<string, string> = {
  network: 'The connection to Telegram failed.',
  timeout: 'Telegram took too long to answer.',
  rate_limited: 'Telegram asked us to slow down.',
  server_error: 'Telegram had a problem.',
  internal: 'An internal error stopped the download.',
  late_needs_confirmation: 'It arrived after the product was approved. It needs your decision.',
  product_closed: 'The product is archived or sold, so it takes no more photos.',
  submission_cancelled: 'The submission was cancelled.',
  image_deleted: 'You deleted this photo.',
  too_large: 'The file is larger than the allowed size.',
  too_many_images: 'The product already has the most photos it can hold.',
}
export function fileReasonText(code: string | null): string {
  if (code === null) return 'No reason was recorded.'
  const own1 = own(FILE_REASON_TEXT, code)
  if (own1) return own1
  if (code.startsWith('retries_exhausted:')) return 'It failed on every attempt.'
  if (code.startsWith('storage_')) return 'The photo could not be saved to storage.'
  return 'This screen does not recognise the reason. Treat it as not confirmed.'
}

export const RECONCILE_CODE_TEXT: Record<string, Display> = {
  ok: { label: 'Matched', tone: 'success', icon: CheckCircle },
  partial: { label: 'Partly checked', tone: 'warning', icon: AlertTriangle },
  list_unsupported: { label: 'Not supported', tone: 'gray', icon: Minus },
  adapter_unavailable: { label: 'Not available', tone: 'warning', icon: AlertTriangle },
  account_not_ready: { label: 'Account not ready', tone: 'warning', icon: AlertTriangle },
  account_not_found: { label: 'Account missing', tone: 'warning', icon: AlertTriangle },
  busy: { label: 'Busy', tone: 'gray', icon: Clock },
  rate_limited: { label: 'Marketplace slowing down', tone: 'gray', icon: Clock },
  cursor_expired: { label: 'Restarted', tone: 'gray', icon: RefreshCw01 },
  too_many_listings: { label: 'Too many listings', tone: 'warning', icon: AlertTriangle },
  provider_error: { label: 'Marketplace error', tone: 'warning', icon: AlertTriangle },
  auth_failed: { label: 'Sign-in needed', tone: 'warning', icon: AlertCircle },
  aborted: { label: 'Stopped', tone: 'gray', icon: Minus },
}
export const reconcileDisplay = (code: string | null): Display => (code === null ? { label: 'Not run yet', tone: 'gray', icon: Clock } : own(RECONCILE_CODE_TEXT, code) ?? NOT_CONFIRMED('Check not confirmed'))

export const RATE_LIMIT_TEXT: Record<string, string> = { rate_limited: 'The marketplace asked us to slow down.', unavailable: 'The marketplace was not available.' }
export const rateLimitText = (code: string): string => own(RATE_LIMIT_TEXT, code) ?? 'The marketplace asked us to wait.'

/** What needs attention, with the sentence under it. `count` is spliced into the title. */
export const ATTENTION_TEXT: Record<string, { title: (n: number) => string; detail: string }> = {
  jobs_failed: { title: (n) => `${n} ${n === 1 ? 'task has' : 'tasks have'} failed`, detail: 'Open the Tasks tab, look at the reason and retry what is safe to retry.' },
  intents_uncertain: { title: (n) => `${n} marketplace ${n === 1 ? 'change has' : 'changes have'} an outcome that is not confirmed`, detail: 'The marketplace may or may not have applied it. Check the listing on the marketplace; it is never repeated blindly.' },
  queue_lag: { title: (n) => `${n} ${n === 1 ? 'task is' : 'tasks are'} waiting longer than expected`, detail: 'The worker may be busy or stopped. Check the worker status below.' },
  jobs_stuck: { title: (n) => `${n} ${n === 1 ? 'task has' : 'tasks have'} been running for over an hour`, detail: 'It may be stuck. "Check the job record" compares the record with the queue.' },
  alerts_failed: { title: (n) => `${n} ${n === 1 ? 'alert was' : 'alerts were'} not delivered`, detail: 'Open the Alerts tab to send them again.' },
  photos_failed: { title: (n) => `${n} ${n === 1 ? 'photo or video' : 'photos or videos'} could not be saved`, detail: 'Open the Alerts tab. Some can be tried again.' },
  rate_limited: { title: (n) => `${n} ${n === 1 ? 'marketplace is' : 'marketplaces are'} asking us to slow down`, detail: 'Nothing to fix: work resumes by itself when the wait ends.' },
}
export const attentionText = (code: string, count: number): { title: string; detail: string } => {
  const t = own(ATTENTION_TEXT, code)
  return t ? { title: t.title(count), detail: t.detail } : { title: 'Something needs attention', detail: 'This screen does not recognise it. Treat it as not confirmed.' }
}

export const REPAIR_TEXT: Record<string, { title: string; help: string; busy: string }> = {
  job_ledger: { title: 'Check the job record', help: 'Compares the record of tasks with the queue and fixes the differences. It never starts a task again.', busy: 'Checking the job record' },
  media: { title: 'Restart stuck photo work', help: 'Gives a new task to photos and files that are waiting with no task behind them. Safe to repeat.', busy: 'Restarting stuck photo work' },
  notifications: { title: 'Restart stuck alerts', help: 'Gives a new send task to alerts that are waiting with no task behind them. Safe to repeat.', busy: 'Restarting stuck alerts' },
}

/** One sentence for the counts a repair returns. */
export function repairSummary(kind: string, counts: Record<string, number>): string {
  const n = (k: string) => counts[k] ?? 0
  const sum = Object.values(counts).reduce((a, b) => a + b, 0)
  if (sum === 0) return 'Nothing needed repair.'
  if (kind === 'job_ledger') return `Repaired the record: ${n('lost')} lost, ${n('exhausted')} out of attempts, ${n('requeued')} put back in line, ${n('adopted')} adopted.`
  if (kind === 'media') return `Restarted ${n('downloads')} ${n('downloads') === 1 ? 'download' : 'downloads'} and ${n('derives')} photo ${n('derives') === 1 ? 'task' : 'tasks'}.`
  if (kind === 'notifications') return `Restarted ${n('notifications')} ${n('notifications') === 1 ? 'alert' : 'alerts'}.`
  return 'Done.'
}

export const AUDIT_ACTION_LABEL: Record<string, string> = {
  'automation.job.retry': 'You retried a task',
  'automation.alert.resend': 'You sent an alert again',
  'automation.file.retry': 'You retried a photo',
  'automation.repair.job_ledger': 'You checked the job record',
  'automation.repair.media': 'You restarted stuck photo work',
  'automation.repair.notifications': 'You restarted stuck alerts',
  'sale.commit': 'A sale was recorded',
}
export const auditActionLabel = (action: string): string => own(AUDIT_ACTION_LABEL, action) ?? (/^[a-z][a-z0-9_.]{0,80}$/.test(action) ? action : 'Change recorded')
export const ACTOR_LABEL: Record<string, string> = { user: 'You', worker: 'The worker', system: 'The system' }
export const actorLabel = (type: string): string => own(ACTOR_LABEL, type) ?? 'Someone'

