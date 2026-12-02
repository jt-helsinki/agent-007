import { createServerFn } from '@tanstack/react-start'
import { getDb, type WorkspaceInfo } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as S from './saved-reports.core'
import { createSavedReportInput, listSavedReportRunsInput, listSavedReportsInput, savedReportIdInput, updateSavedReportInput } from './saved-report-schemas'
import { requireWorkspace } from './workspace-middleware'

// Saved and scheduled reports (task RPT04). Contract: docs/ui-data-contract.md (*Saved and scheduled reports*). EVERY function lists requireAuth AND requireWorkspace
// (test/server-fn-guard.test.ts fails otherwise); the workspace is `context.workspace`, never input. A run only queues the worker job; the file is downloaded from
// GET /api/exports/<id>, the only way it leaves the server. Nothing here computes a figure or calls a marketplace.

const ctxOf = (context: { user: { id: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, workspace: context.workspace })

/** The saved reports (by name) with their schedule state, what their period resolves to now, and the newest run of each. */
export const listSavedReports = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listSavedReportsInput)
  .handler(({ context }) => mapErrors('listSavedReports', async () => S.listSavedReportsCore(getDb(), ctxOf(context))))

/** Saves a validated scope (and an optional schedule). Refusals are fixed codes (422, 409 for a taken name or a cap). */
export const createSavedReport = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(createSavedReportInput)
  .handler(({ data, context }) => mapErrors('createSavedReport', async () => S.createSavedReportCore(getDb(), ctxOf(context), data)))

/** Version-checked edit (rename, filters, format, schedule, switch on or off): `{ ok: false, code: 'version_conflict', latest }` instead of a write when the report changed meanwhile. */
export const updateSavedReport = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(updateSavedReportInput)
  .handler(({ data, context }) => mapErrors('updateSavedReport', async () => S.updateSavedReportCore(getDb(), ctxOf(context), data)))

export const deleteSavedReport = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(savedReportIdInput)
  .handler(({ data, context }) => mapErrors('deleteSavedReport', async () => S.deleteSavedReportCore(getDb(), ctxOf(context), data)))

/** Queues an export of the saved report now (the same file, retention and download as any export). */
export const runSavedReport = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(savedReportIdInput)
  .handler(({ data, context }) => mapErrors('runSavedReport', async () => S.runSavedReportCore(getDb(), ctxOf(context), data)))

/** The run history of one saved report (newest first): scheduled and manual runs with each export's own status, fixed error code, expiry and download link. */
export const listSavedReportRuns = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listSavedReportRunsInput)
  .handler(({ data, context }) => mapErrors('listSavedReportRuns', async () => S.listSavedReportRunsCore(getDb(), ctxOf(context), data)))
