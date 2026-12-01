import { createServerFn } from '@tanstack/react-start'
import { getDb, type WorkspaceInfo } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as R from './reconciliation.core'
import { listReconciliationInput, previewReconciliationInput, requestReconciliationInput, resolveReconciliationInput } from './reconciliation-schemas'
import { requireWorkspace } from './workspace-middleware'

// Reconciliation (task S04). Contract: docs/ui-data-contract.md (*Reconciliation*). EVERY function lists requireAuth AND requireWorkspace
// (test/server-fn-guard.test.ts fails otherwise); the workspace is `context.workspace`, never input. None of them calls a marketplace: a run is queued for
// the worker, a resolution is an explicit, version-checked choice (preview first) that at most queues an ordinary listing command.

const ctxOf = (context: { user: { id: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, workspace: context.workspace })

/** Differences (external edits, missing, orphan, state mismatch, unknown) with filters and pagination, open first. */
export const listReconciliation = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listReconciliationInput)
  .handler(({ data, context }) => mapErrors('listReconciliation', async () => R.listReconciliationCore(getDb(), ctxOf(context), data)))

/** The last run of every account: when, how it ended (a fixed code), counts and open differences. */
export const getReconciliationStatus = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(({ context }) => mapErrors('getReconciliationStatus', async () => R.getReconciliationStatusCore(getDb(), ctxOf(context))))

/** What one choice would do to one difference right now (exact effect, risk, warnings, refusal). Writes nothing. */
export const previewReconciliation = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(previewReconciliationInput)
  .handler(({ data, context }) => mapErrors('previewReconciliation', async () => R.previewReconciliationCore(getDb(), ctxOf(context), data)))

/** Applies ONE explicit choice to an explicit selection; each target is version-checked, idempotent and answered on its own. */
export const resolveReconciliation = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(resolveReconciliationInput)
  .handler(({ data, context }) => mapErrors('resolveReconciliation', async () => R.resolveReconciliationCore(getDb(), ctxOf(context), data)))

/** Queues a run for one account now (deduplicated: a repeat before it starts is the same job; a run in progress is not doubled). */
export const requestReconciliation = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(requestReconciliationInput)
  .handler(({ data, context }) => mapErrors('requestReconciliation', async () => R.requestReconciliationCore(getDb(), ctxOf(context), data)))
