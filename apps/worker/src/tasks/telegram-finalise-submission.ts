import { finaliseSubmission, NonRetryableError } from '@marketplace/db'
import type { TaskHandler } from './types.ts'

/**
 * The persisted completion timer of a Telegram submission (task C02). Idempotent by construction: `finaliseSubmission` locks the
 * submission row and rechecks its state, so a re-delivery, a stale run after a newer album part, or two racing runs create ONE
 * product. Logs outcome codes only: never a caption, a chat id or a title (personal data).
 */
export const telegramFinaliseSubmission: TaskHandler<'telegram.finalise_submission'> = async (payload, context) => {
  const result = await finaliseSubmission(context.db, { workspaceId: payload.workspaceId, submissionId: payload.submissionId })
  context.log(`finalise submission: ${result.outcome}${result.outcome === 'failed' ? ` (${result.code})` : ''}`)
  // A submission that does not exist in the workspace will not appear by retrying.
  if (result.outcome === 'not_found') throw new NonRetryableError('submission not found')
}
