import { createServerFn } from '@tanstack/react-start'
import { getDb, type WorkspaceInfo } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as E from './report-export.core'
import { getReportExportInput, listReportExportsInput, requestReportExportInput } from './report-export-schemas'
import { requireWorkspace } from './workspace-middleware'

// Report exports (task RPT03). Contract: docs/ui-data-contract.md (*Report exports*). EVERY function lists requireAuth AND requireWorkspace
// (test/server-fn-guard.test.ts fails otherwise); the workspace is `context.workspace`, never input. A request only queues the worker job; the file is
// downloaded from GET /api/exports/<id> (src/routes/api.exports.$id.ts), the only way it leaves the server.

const ctxOf = (context: { user: { id: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, workspace: context.workspace })

/** Queues the generation of a CSV, XLSX or PDF export of a report scope. Returns the export (status `requested`). */
export const requestReportExport = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(requestReportExportInput)
  .handler(({ data, context }) => mapErrors('requestReportExport', async () => E.requestReportExportCore(getDb(), ctxOf(context), data)))

/** The most recent exports (newest first) with status, fixed error code, expiry and, while downloadable, the download URL. */
export const listReportExports = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listReportExportsInput)
  .handler(({ data, context }) => mapErrors('listReportExports', async () => E.listReportExportsCore(getDb(), ctxOf(context), data)))

/** One export (for polling while it is generating). */
export const getReportExport = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(getReportExportInput)
  .handler(({ data, context }) => mapErrors('getReportExport', async () => E.getReportExportCore(getDb(), ctxOf(context), data)))
