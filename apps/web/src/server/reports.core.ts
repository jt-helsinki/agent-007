// Report function without TanStack Start, so Vitest runs it against real PostgreSQL (same layering as sales.core.ts). `ctx` comes from the middleware, never from input.
// `runReport` does not authenticate: the server function lists requireAuth and requireWorkspace and this core passes `ctx.workspace.id` only. Nothing here calls a
// marketplace, the filesystem or an AI provider; the read is one REPEATABLE READ, READ ONLY snapshot (docs/reporting.md).
import { ReportError, runReport, type Db } from '@marketplace/db'
import { resolveScope } from '@marketplace/domain'
import type { Ctx } from './ctx'
import { toReportDto, type ReportDto } from './reports-dto'
import type { ReportInput } from './reports-schemas'

export async function getReportCore(db: Db, ctx: Ctx, input: ReportInput): Promise<ReportDto> {
  const { metrics, ...scopeInput } = input
  // Refuse a scope that does not mean anything before opening a transaction. `runReport` validates again against the workspace's own time zone, in its snapshot.
  const resolved = resolveScope(scopeInput, { timezone: ctx.workspace.timezone })
  if (!resolved.ok) throw new ReportError(resolved.code)
  return toReportDto(await runReport(db, ctx.workspace.id, scopeInput, metrics))
}
