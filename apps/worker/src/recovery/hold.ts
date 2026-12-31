// Recovery hold (task H03, N16): while `recovery.mode` is on, NOTHING is sent to a marketplace. The two places that write (listing commands and quantity
// sync, the only callers of a write operation in the worker) ask here first. A held command is not failed and not uncertain: the claim is given back
// WITHOUT spending an attempt and the same job is queued again five minutes later, so it runs by itself once the owner resumes. Reads (order polling,
// reconciliation, health) are not held: they are how recovery finds out what happened. The setting is read on every attempt (a restored database with
// jobs already queued is safe), and a failed read throws: no answer is never "writes allowed".
import { readRecoveryMode, releaseIntentClaim, type Db } from '@marketplace/db'

/** Five minutes: a held command costs one claim, one release and one queued job per round, so a long recovery stays cheap; a resume releases them within this time. */
export const RECOVERY_HOLD_MS = 300_000

type Held = { id: string; workspaceId: string; fence: number; priorStatus: 'pending' | 'uncertain' | 'in_progress' }

/** True when the command was held (the caller returns at once and sends nothing). Logs the id and a fixed word only. */
export async function holdIfRecovery(db: Db, intent: Held, reschedule: (delayMs: number) => Promise<void>, log: (line: string) => void): Promise<boolean> {
  if (!(await readRecoveryMode(db, intent.workspaceId)).active) return false
  if (await releaseIntentClaim(db, intent)) await reschedule(RECOVERY_HOLD_MS)
  log(`recovery: intent ${intent.id} held, external writes are off`)
  return true
}
