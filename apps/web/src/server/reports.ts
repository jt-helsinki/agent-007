import { createServerFn } from '@tanstack/react-start'
import { getDb, type WorkspaceInfo } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as R from './reports.core'
import { reportInput } from './reports-schemas'
import { requireWorkspace } from './workspace-middleware'

// Reports (task RPT02). Contract: docs/reporting.md and docs/ui-data-contract.md (*Reports*). The function lists requireAuth AND requireWorkspace (test/server-fn-guard.test.ts fails
// otherwise); the workspace is `context.workspace`, never input. It reads only (no marketplace call, no AI, no write, no file).

const ctxOf = (context: { user: { id: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, workspace: context.workspace })

/** One report: the requested metrics (default all) in one read-consistent snapshot, with the as-of instant, the metric versions and the resolved scope. Money is exact, unknown stays unknown. */
export const getReport = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(reportInput)
  .handler(({ data, context }) => mapErrors('getReport', async () => R.getReportCore(getDb(), ctxOf(context), data)))
