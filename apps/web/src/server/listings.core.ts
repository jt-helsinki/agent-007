// Listing matrix, channel and command functions without TanStack Start, so Vitest runs them against real PostgreSQL. The server functions
// in listings.ts add the middleware (requireAuth + requireWorkspace), validation and error mapping. `ctx` comes from the middleware,
// never from the input. Nothing here calls a marketplace: commands are only QUEUED (M05), the worker talks to the provider.
import {
  ListingError, approveListingRevisions, listBatchResults, prepareListings, previewListingCommand, readChannelView, readFlatListings, readListingAccounts, readListingCells, readListingMatrix,
  readRevisionSnapshot, requestListingCommands, updateListingOverrides, type Db, type TargetResult,
} from '@marketplace/db'
import { commandSupport, readAccountCapabilities, type ListingCommand } from '@marketplace/domain'
import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { Ctx } from './ctx'
import {
  toApproveResultDto, toBatchResultsDto, toCellDto, toChannelDto, toCommandTargetResultDto, toFlatDto, toMatrixDto, toRevisionSnapshotDto,
  type ApproveResultDto, type BatchResultsDto, type CellDto, type ChannelDto, type CommandTargetResultDto, type FlatListingsDto, type ListingMatrixDto, type PrepareResultDto,
  type RevisionSnapshotDto, type UpdateOverridesResultDto,
} from './listing-dto'
import type {
  approveRevisionsInput, flatListingsInput, listingMatrixInput, prepareListingsInput, previewCommandsInput, requestCommandsInput, updateOverridesInput,
} from './listing-schemas'

const actorOf = (ctx: Ctx) => ({ type: 'user' as const, userId: ctx.userId })
/** Drops undefined keys: the repository types do not accept `undefined` for an optional property. */
const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

export async function getListingMatrixCore(db: Db, ctx: Ctx, input: z.output<typeof listingMatrixInput>): Promise<ListingMatrixDto> {
  return toMatrixDto(await readListingMatrix(db, ctx.workspace.id, defined(input)))
}

export async function listListingsCore(db: Db, ctx: Ctx, input: z.output<typeof flatListingsInput>): Promise<FlatListingsDto> {
  return toFlatDto(await readFlatListings(db, ctx.workspace.id, defined(input)))
}

export async function getListingChannelCore(db: Db, ctx: Ctx, listingId: string): Promise<ChannelDto> {
  const view = await readChannelView(db, ctx.workspace.id, listingId)
  if (!view) throw new ListingError('not_found')
  return toChannelDto(view)
}

export async function getRevisionSnapshotCore(db: Db, ctx: Ctx, revisionId: string): Promise<RevisionSnapshotDto> {
  const snapshot = await readRevisionSnapshot(db, ctx.workspace.id, revisionId)
  if (!snapshot) throw new ListingError('not_found')
  return toRevisionSnapshotDto(snapshot)
}

export async function prepareListingsCore(db: Db, ctx: Ctx, input: z.output<typeof prepareListingsInput>, correlationId: string = randomUUID()): Promise<{ results: PrepareResultDto[] }> {
  const results = await prepareListings(db, { workspaceId: ctx.workspace.id, actor: actorOf(ctx), productId: input.productId, accountIds: input.accountIds, correlationId })
  return { results }
}

export async function updateListingOverridesCore(db: Db, ctx: Ctx, input: z.output<typeof updateOverridesInput>, correlationId: string = randomUUID()): Promise<UpdateOverridesResultDto> {
  const result = await updateListingOverrides(db, { workspaceId: ctx.workspace.id, actor: actorOf(ctx), listingId: input.listingId, expectedVersion: input.expectedVersion, patch: input.patch, correlationId })
  if (result.kind === 'invalid') return { ok: false, code: 'invalid_override', issues: result.issues.map((i) => ({ field: i.field, code: i.code })) }
  const channel = await getListingChannelCore(db, ctx, input.listingId)
  if (result.kind === 'conflict') return { ok: false, code: 'version_conflict', latest: channel }
  if (result.kind === 'unchanged') return { ok: true, unchanged: true, changedFields: [], approval: null, channel }
  return { ok: true, unchanged: false, changedFields: [...result.changedFields], approval: result.approval, channel }
}

/** The local validation of the named listings (live, nothing stored): each cell with `validation`, `approval` and `actions`. Unknown ids are skipped. */
export async function validateListingsCore(db: Db, ctx: Ctx, listingIds: readonly string[]): Promise<{ items: CellDto[] }> {
  return { items: (await readListingCells(db, ctx.workspace.id, listingIds)).map(toCellDto) }
}

export async function approveRevisionsCore(db: Db, ctx: Ctx, input: z.output<typeof approveRevisionsInput>, correlationId: string = randomUUID()): Promise<{ results: ApproveResultDto[] }> {
  const results = await approveListingRevisions(db, { workspaceId: ctx.workspace.id, userId: ctx.userId, targets: input.targets, correlationId })
  return { results: results.map(toApproveResultDto) }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Commands: M05's preview and request, plus the account's declared operations. A target whose adapter cannot do what the command needs
// (`operation_unsupported`) or whose account has no stored manifest (`manifest_unavailable`) is refused here, the way the worker would
// refuse it later (`unsupported_capability`), so it never becomes a queued intent that is certain to fail.

async function supportBlocks(db: Db, ctx: Ctx, command: ListingCommand, results: readonly TargetResult[]): Promise<Map<string, 'manifest_unavailable' | 'operation_unsupported'>> {
  const accounts = await readListingAccounts(db, ctx.workspace.id, results.flatMap((r) => (r.accountId ? [r.listingId] : [])))
  const out = new Map<string, 'manifest_unavailable' | 'operation_unsupported'>()
  for (const r of results) {
    const account = accounts.get(r.listingId)
    if (!account || r.decision === 'already_requested') continue
    const support = commandSupport(readAccountCapabilities(account.capabilities), command, r.action)
    if (!support.ok) out.set(r.listingId, support.code)
  }
  return out
}

const withSupport = (r: TargetResult, code: string | undefined): TargetResult =>
  code === undefined ? r : { ...r, decision: 'refused', action: null, blocks: r.blocks.some((b) => b.code === code) ? r.blocks : [...r.blocks, { code: code as never }], intentId: null }

/** What each target would do now, and every reason when it would not. Writes nothing. */
export async function previewCommandsCore(db: Db, ctx: Ctx, input: z.output<typeof previewCommandsInput>): Promise<{ results: CommandTargetResultDto[] }> {
  const results = await previewListingCommand(db, { workspaceId: ctx.workspace.id, command: input.command, targets: input.targets.map(targetOf) })
  const blocked = await supportBlocks(db, ctx, input.command, results)
  return { results: results.map((r) => toCommandTargetResultDto(withSupport(r, blocked.get(r.listingId)))) }
}

const targetOf = (t: { listingId: string; revisionId?: string | undefined }) => (t.revisionId === undefined ? { listingId: t.listingId } : { listingId: t.listingId, revisionId: t.revisionId })

/**
 * Queues the command for each explicitly named target (one transaction each, M05). Targets the adapter cannot serve are refused first.
 * The answer is per target and in input order; `batchId` reads the durable per-target outcomes later (`getListingBatchResults`).
 */
export async function requestCommandsCore(db: Db, ctx: Ctx, input: z.output<typeof requestCommandsInput>): Promise<{ batchId: string; results: CommandTargetResultDto[] }> {
  const workspaceId = ctx.workspace.id
  const batchId = input.batchId ?? randomUUID()
  const targets = input.targets.map(targetOf)
  const preview = await previewListingCommand(db, { workspaceId, command: input.command, targets })
  const blocked = await supportBlocks(db, ctx, input.command, preview)
  const blockedIds = new Set([...blocked.keys()].map((id) => id.toLowerCase()))
  const sendable = targets.filter((t) => !blockedIds.has(t.listingId.toLowerCase()))
  const done = new Map<string, TargetResult>()
  if (sendable.length > 0) {
    const requested = await requestListingCommands(db, { workspaceId, command: input.command, targets: sendable, actor: actorOf(ctx), batchId, ...(input.reason === undefined ? {} : { reason: input.reason }) })
    for (const r of requested.results) done.set(r.listingId.toLowerCase(), r)
  }
  const results = preview.map((p) => {
    const code = blocked.get(p.listingId)
    return toCommandTargetResultDto(code !== undefined ? withSupport(p, code) : (done.get(p.listingId.toLowerCase()) ?? p))
  })
  return { batchId, results }
}

export async function getBatchResultsCore(db: Db, ctx: Ctx, batchId: string): Promise<BatchResultsDto> {
  return toBatchResultsDto(batchId, await listBatchResults(db, ctx.workspace.id, batchId))
}
