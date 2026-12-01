// Listing commands (task M05): the database side of publish, update and delist. The rules are pure and live in
// `@marketplace/domain` (`listing-commands.ts`); this file loads the snapshot they need, queues one operation intent plus one job per
// target in ONE transaction per target, and writes the settlement of the worker's remote call. It calls no adapter and no network.
//
// Lifecycle of one `operation_intents` row (one command on one listing; the unique `operation_key` is the idempotency key):
//   pending --claim--> in_progress --success--------> succeeded
//                                 --refused / failed-> failed      (a request for the same key reopens it as pending)
//                                 --rate limit etc.--> pending     (the queue retries)
//                                 --outcome unknown--> uncertain   (stays OPEN: blocks every other command on the listing until
//                                                                    the worker has read the remote state and settled it)
// `result` is a JSON object: `request` (command, revision, batch, reason, the listing's state before the request) and, once settled,
// `outcome` ({ code }). `writeStarted` is true from just before the remote write until the outcome is known: an attempt that finds it
// still true (crash, lease expiry, timeout) must READ the remote state before writing again.
// Authorisation is the CALLER's job (server functions: requireAuth + requireWorkspace); every query here is scoped by `workspaceId`.
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import {
  LISTING_COMMAND_TYPES, QUANTITY_OPERATION_TYPE, listingCommandKey, moneyFromJSON, money, needsImmediateDelist, planListingCommand, OPEN_INTENT_STATUSES, readAccountCapabilities, requiredFieldsOfCapabilities,
  NotificationError, type CommandAction, type CommandBlock, type CommandSnapshot, type JsonObject, type ListingCommand, type ListingPayload, type MaterialContent,
  type RemoteObservation, type Settlement,
} from '@marketplace/domain'
import type { Db, DbOrTx, Tx } from './client.ts'
import { recordAudit, type AuditActor } from './audit.ts'
import { transitionProductStatus } from './inventory.ts'
import { enqueueJob } from './jobs/enqueue.ts'
import { enqueueNotification, NotificationStoreError } from './notifications.ts'
import { listingExternalRefs, listingRevisions, listings, marketplaceAccounts, operationIntents, productImages, products } from './schema/index.ts'

export const LISTING_COMMAND_LEASE_MS = 3 * 60_000
export const MAX_COMMAND_TARGETS = 200
export const listingQueueName = (accountId: string): string => `acct:${accountId}`

export class ListingCommandError extends Error {
  readonly code: 'invalid_input'
  constructor(code: 'invalid_input', message: string) {
    super(message)
    this.name = 'ListingCommandError'
    this.code = code
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const END_REASONS = ['sold_elsewhere', 'out_of_stock', 'owner_request', 'other'] as const
export type EndReason = (typeof END_REASONS)[number]

export type CommandTarget = { readonly listingId: string; /** publish and update: the revision to publish (default: the latest approved one). */ readonly revisionId?: string }
export type RequiredFieldsOf = (account: { readonly providerKey: string; readonly capabilities: unknown }) => readonly string[]

/** Default: the stored manifest copy's rule (`requiresCategory`, `requiresCondition`: the same rule the worker applies from the adapter's manifest) plus an explicit `capabilities.requiredFields` list. The worker passes the adapter manifest's rule. */
export const requiredFieldsFromCapabilities: RequiredFieldsOf = (account) => requiredFieldsOfCapabilities(readAccountCapabilities(account.capabilities))

type ListingRow = typeof listings.$inferSelect
type AccountRow = typeof marketplaceAccounts.$inferSelect
type ProductRow = typeof products.$inferSelect
type IntentRow = typeof operationIntents.$inferSelect

/**
 * What the buyer would see of a product today, in the shape the revision rules hash (`MaterialContent`): the text fields, the default
 * price, and the uploaded PHOTOS in display order with the primary flag. The one definition used to decide whether an approval is still
 * current (videos are not part of the payload).
 */
export async function readMaterialContent(executor: DbOrTx, product: ProductRow): Promise<MaterialContent> {
  const images = await executor
    .select({ id: productImages.id, isPrimary: productImages.isPrimary })
    .from(productImages)
    .where(and(eq(productImages.workspaceId, product.workspaceId), eq(productImages.productId, product.id), eq(productImages.mediaKind, 'image'), eq(productImages.uploadState, 'uploaded')))
    .orderBy(asc(productImages.position), asc(productImages.id))
  return toMaterialContent(product, images)
}

/** The mapping from a product row and its uploaded photos (display order) to `MaterialContent`: the one definition `readMaterialContent` and the batched matrix read share. */
export function toMaterialContent(product: ProductRow, images: readonly { id: string; isPrimary: boolean }[]): MaterialContent {
  return {
    title: product.title,
    description: product.description,
    keywords: product.keywords,
    category: product.category,
    condition: product.condition,
    attributes: product.attributes as JsonObject,
    price: product.defaultPriceMinor === null ? null : money(product.defaultPriceMinor, product.currency),
    images: images.map((i) => ({ id: i.id, primary: i.isPrimary })),
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * `listing_revisions.payload` is the JSON form of a `ListingPayload` (`payloadToJson`: money as `{minor, currency}` strings). Back to the
 * typed form. A payload that cannot be read becomes an empty one, whose hash differs from the recorded one: `canPublish` then blocks it
 * as `revision_payload_corrupt`.
 */
export function payloadOfRevision(stored: unknown): ListingPayload {
  const empty: ListingPayload = { title: null, description: null, keywords: [], category: null, condition: null, attributes: {}, price: null, images: [], overrides: {} }
  if (!isRecord(stored)) return empty
  try {
    const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
    return {
      title: str(stored.title), description: str(stored.description), category: str(stored.category), condition: str(stored.condition),
      keywords: Array.isArray(stored.keywords) ? stored.keywords.filter((k): k is string => typeof k === 'string') : [],
      attributes: isRecord(stored.attributes) ? (stored.attributes as JsonObject) : {},
      price: stored.price === null || stored.price === undefined ? null : moneyFromJSON(stored.price),
      images: Array.isArray(stored.images) ? stored.images.flatMap((i) => (isRecord(i) && typeof i.id === 'string' ? [{ id: i.id, primary: i.primary === true }] : [])) : [],
      overrides: isRecord(stored.overrides) ? (stored.overrides as JsonObject) : {},
    }
  } catch {
    return empty
  }
}

export type LoadedTarget = {
  readonly listing: ListingRow
  readonly account: AccountRow
  readonly product: ProductRow
  readonly revisionId: string | null
  readonly revisionMissing: boolean
  readonly snapshot: CommandSnapshot
}

/** Loads everything `planListingCommand` needs for one listing. `lock` takes the listing row `FOR UPDATE` (the request and the settlement serialise on it). Null: no such listing in this workspace. */
export async function loadCommandTarget(
  executor: DbOrTx,
  input: { workspaceId: string; listingId: string; command: ListingCommand; revisionId?: string; lock?: boolean; requiredFields?: RequiredFieldsOf },
): Promise<LoadedTarget | null> {
  const { workspaceId, listingId, command } = input
  if (!UUID.test(listingId)) return null
  const query = executor.select().from(listings).where(and(eq(listings.id, listingId), eq(listings.workspaceId, workspaceId)))
  const [listing] = await (input.lock ? query.for('update') : query)
  if (!listing) return null
  const [account] = await executor.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, listing.accountId), eq(marketplaceAccounts.workspaceId, workspaceId)))
  const [product] = await executor.select().from(products).where(and(eq(products.id, listing.productId), eq(products.workspaceId, workspaceId)))
  if (!account || !product) return null

  let revision: (typeof listingRevisions.$inferSelect) | undefined
  let revisionMissing = false
  if (command !== 'delist') {
    if (input.revisionId !== undefined) {
      if (UUID.test(input.revisionId)) {
        ;[revision] = await executor.select().from(listingRevisions).where(and(eq(listingRevisions.id, input.revisionId), eq(listingRevisions.listingId, listingId), eq(listingRevisions.workspaceId, workspaceId)))
      }
      revisionMissing = revision === undefined
    } else {
      ;[revision] = await executor
        .select().from(listingRevisions)
        .where(and(eq(listingRevisions.listingId, listingId), eq(listingRevisions.workspaceId, workspaceId), isNotNull(listingRevisions.approvedAt)))
        .orderBy(desc(listingRevisions.revisionNumber)).limit(1)
    }
  }
  const content = await readMaterialContent(executor, product)
  const requiredFields = (input.requiredFields ?? requiredFieldsFromCapabilities)(account)
  const snapshot: CommandSnapshot = {
    listing: {
      desiredState: listing.desiredState, observedState: listing.observedState, operationState: listing.operationState,
      externalListingId: listing.externalListingId, remoteRevision: listing.remoteRevision, publishedRevisionId: listing.publishedRevisionId, drift: listing.drift,
    },
    account: { enabled: account.enabled, overrides: listing.overrides as JsonObject, requiredFields, health: account.health as CommandSnapshot['account']['health'] },
    product: { status: product.status, archived: product.archivedAt !== null, version: product.version, available: product.onHand - product.reserved, content },
    revision: revision
      ? { id: revision.id, productVersion: revision.productVersion, payload: payloadOfRevision(revision.payload), payloadHash: revision.payloadHash, approved: revision.approvedAt !== null }
      : null,
  }
  return { listing, account, product, revisionId: revision?.id ?? null, revisionMissing, snapshot }
}

export type TargetDecision = 'would_queue' | 'queued' | 'already_requested' | 'refused'
export type TargetResult = {
  readonly listingId: string
  readonly productId: string | null
  readonly accountId: string | null
  readonly decision: TargetDecision
  readonly action: CommandAction | null
  readonly blocks: readonly CommandBlock[]
  readonly revisionId: string | null
  readonly intentId: string | null
  readonly operationKey: string | null
}

const refusedResult = (listingId: string, blocks: readonly CommandBlock[], over: Partial<TargetResult> = {}): TargetResult => ({
  listingId, productId: null, accountId: null, decision: 'refused', action: null, blocks, revisionId: null, intentId: null, operationKey: null, ...over,
})

function validateTargets(targets: readonly CommandTarget[]): CommandTarget[] {
  if (!Array.isArray(targets) || targets.length === 0) throw new ListingCommandError('invalid_input', 'a command needs at least one target')
  if (targets.length > MAX_COMMAND_TARGETS) throw new ListingCommandError('invalid_input', `at most ${MAX_COMMAND_TARGETS} targets per command`)
  const seen = new Set<string>()
  const out: CommandTarget[] = []
  for (const target of targets) {
    if (typeof target?.listingId !== 'string') throw new ListingCommandError('invalid_input', 'a target needs a listingId')
    if (target.revisionId !== undefined && typeof target.revisionId !== 'string') throw new ListingCommandError('invalid_input', 'revisionId must be a string')
    const key = target.listingId.toLowerCase()
    if (seen.has(key)) continue // the same listing twice in one batch is one target
    seen.add(key)
    out.push(target)
  }
  return out
}

/** Intents of the listing that are open (pending, in progress, uncertain), oldest first. */
async function openIntents(executor: DbOrTx, workspaceId: string, listingId: string): Promise<IntentRow[]> {
  return executor.select().from(operationIntents)
    .where(and(eq(operationIntents.workspaceId, workspaceId), eq(operationIntents.listingId, listingId), inArray(operationIntents.status, [...OPEN_INTENT_STATUSES])))
    .orderBy(asc(operationIntents.createdAt))
}

async function succeededCount(executor: DbOrTx, workspaceId: string, listingId: string): Promise<number> {
  const [row] = await executor.select({ n: sql<number>`count(*)::int` }).from(operationIntents)
    .where(and(eq(operationIntents.workspaceId, workspaceId), eq(operationIntents.listingId, listingId), eq(operationIntents.status, 'succeeded')))
  return row?.n ?? 0
}

/** The decision for one target; shared by the preview (read only) and the request (inside the target's transaction). */
async function decide(
  executor: DbOrTx,
  input: { workspaceId: string; command: ListingCommand; target: CommandTarget; lock: boolean; requiredFields?: RequiredFieldsOf },
): Promise<{ result: TargetResult; loaded: LoadedTarget | null; key: string | null; existing: IntentRow | null }> {
  const { workspaceId, command, target } = input
  const loaded = await loadCommandTarget(executor, { workspaceId, listingId: target.listingId, command, ...(target.revisionId === undefined ? {} : { revisionId: target.revisionId }), lock: input.lock, ...(input.requiredFields ? { requiredFields: input.requiredFields } : {}) })
  if (!loaded) return { result: refusedResult(target.listingId, [{ code: 'listing_not_found' }]), loaded: null, key: null, existing: null }
  const base = { listingId: loaded.listing.id, productId: loaded.product.id, accountId: loaded.account.id, revisionId: loaded.revisionId }
  if (loaded.revisionMissing) return { result: refusedResult(target.listingId, [{ code: 'revision_not_for_listing' }], base), loaded, key: null, existing: null }

  const subject = command === 'delist' ? loaded.listing.publishedRevisionId : loaded.revisionId
  if (command !== 'delist' && subject === null) {
    const plan = planListingCommand(command, loaded.snapshot)
    return { result: refusedResult(target.listingId, plan.ok ? [{ code: 'no_revision' }] : plan.blocks, base), loaded, key: null, existing: null }
  }
  const key = listingCommandKey({ command, listingId: loaded.listing.id, subject, cycle: await succeededCount(executor, workspaceId, loaded.listing.id) })
  const open = await openIntents(executor, workspaceId, loaded.listing.id)
  const same = open.find((i) => i.operationKey === key)
  if (same) return { result: { ...base, decision: 'already_requested', action: null, blocks: [], intentId: same.id, operationKey: key }, loaded, key, existing: same }
  // A QUANTITY sync (task S03) yields: a delist (the remedy) goes past any of them and cancels the pending ones; every other command supersedes a PENDING one (nothing was sent yet).
  // A quantity sync that is in progress or uncertain still blocks a publish or update (its outcome must be known first).
  const blocking = open.filter((i) => !(i.operationType === QUANTITY_OPERATION_TYPE && (command === 'delist' || i.status === 'pending')))
  if (blocking.length > 0) return { result: refusedResult(target.listingId, [{ code: 'operation_in_progress' }], { ...base, operationKey: key }), loaded, key, existing: null }

  const plan = planListingCommand(command, loaded.snapshot)
  if (!plan.ok) return { result: refusedResult(target.listingId, plan.blocks, { ...base, operationKey: key }), loaded, key, existing: null }
  const [closed] = await executor.select().from(operationIntents).where(and(eq(operationIntents.workspaceId, workspaceId), eq(operationIntents.operationKey, key)))
  return { result: { ...base, decision: 'would_queue', action: plan.action, blocks: [], intentId: closed?.id ?? null, operationKey: key }, loaded, key, existing: closed ?? null }
}

/**
 * PREVIEW (read only): per target, what the command would do right now and, when it would not run, every reason why. Nothing is written.
 * A target that already has the same command open is `already_requested`. Duplicates in the list collapse.
 */
export async function previewListingCommand(
  executor: DbOrTx,
  input: { workspaceId: string; command: ListingCommand; targets: readonly CommandTarget[]; requiredFields?: RequiredFieldsOf },
): Promise<TargetResult[]> {
  const targets = validateTargets(input.targets)
  const out: TargetResult[] = []
  for (const target of targets) {
    out.push((await decide(executor, { workspaceId: input.workspaceId, command: input.command, target, lock: false, ...(input.requiredFields ? { requiredFields: input.requiredFields } : {}) })).result)
  }
  return out
}

export type RequestListingCommandsInput = {
  workspaceId: string
  command: ListingCommand
  targets: readonly CommandTarget[]
  actor: AuditActor
  /** Delist only. Default `owner_request`. */
  reason?: EndReason
  /** The durable batch id of a bulk command (default: a new one). All intents of the batch carry it; `listBatchResults` reads it. */
  batchId?: string
  requiredFields?: RequiredFieldsOf
}

const PRIORITY: { readonly [C in ListingCommand]: 'critical' | 'normal' } = { publish: 'normal', update: 'normal', delist: 'critical' }
const IN_FLIGHT = { publish: 'publishing', update: 'updating', delist: 'delisting' } as const

/** One target inside its own transaction: decide again under the listing lock, then intent + listing state + job + audit, or nothing. */
export async function queueOne(tx: Tx, input: RequestListingCommandsInput & { target: CommandTarget; batchId: string }): Promise<TargetResult> {
  const { workspaceId, command, target } = input
  const decision = await decide(tx, { workspaceId, command, target, lock: true, ...(input.requiredFields ? { requiredFields: input.requiredFields } : {}) })
  const { result, loaded, key, existing } = decision
  if (result.decision !== 'would_queue' || !loaded || !key) return result
  const { listing } = loaded
  const request = {
    command, action: result.action, revisionId: result.revisionId, batchId: input.batchId, reason: command === 'delist' ? (input.reason ?? 'owner_request') : null,
    previous: { desiredState: listing.desiredState, operationState: listing.operationState, lastError: listing.lastError },
  }
  let intent: IntentRow
  if (existing) {
    // A failed or cancelled intent of the same key (the owner asks again): reopen it. Nothing was applied remotely, or the outcome is known.
    const [reopened] = await tx.update(operationIntents)
      .set({ status: 'pending', attempts: 0, lastError: null, completedAt: null, result: { request }, version: sql`${operationIntents.version} + 1` })
      .where(and(eq(operationIntents.id, existing.id), eq(operationIntents.workspaceId, workspaceId), inArray(operationIntents.status, ['failed', 'cancelled']))).returning()
    if (!reopened) return { ...result, decision: 'already_requested' }
    intent = reopened
  } else {
    const [created] = await tx.insert(operationIntents).values({
      workspaceId, operationKey: key, operationType: LISTING_COMMAND_TYPES[command], listingId: listing.id, revisionId: result.revisionId,
      targetType: 'listing', targetId: listing.id, expectedProductVersion: loaded.product.version, status: 'pending',
      priority: PRIORITY[command] === 'critical' ? -10 : 0, result: { request },
    }).returning()
    intent = created!
  }
  await cancelPendingQuantityIntents(tx, workspaceId, listing.id)
  await tx.update(listings)
    .set({ desiredState: command === 'delist' ? 'inactive' : 'active', operationState: IN_FLIGHT[command], lastError: null, version: sql`${listings.version} + 1` })
    .where(and(eq(listings.id, listing.id), eq(listings.workspaceId, workspaceId)))
  await enqueueJob(tx, {
    workspaceId, task: LISTING_COMMAND_TYPES[command], payload: { workspaceId, intentId: intent.id }, priority: PRIORITY[command], jobKey: key,
    queueName: listingQueueName(loaded.account.id), operationIntentId: intent.id, entity: { type: 'listing', id: listing.id }, correlationId: input.batchId,
  })
  await recordAudit(tx, {
    workspaceId, actor: input.actor, source: input.actor.type === 'user' ? 'ui' : 'worker', action: `listing.${command}_requested`, targetType: 'listing', targetId: listing.id,
    change: { intentId: intent.id, revisionId: result.revisionId, action: result.action, batchId: input.batchId }, correlationId: input.batchId,
  })
  return { ...result, decision: 'queued', intentId: intent.id }
}

/** A command that supersedes pending quantity syncs closes them (`cancelled`, code `superseded`); their queued jobs find a closed intent and do nothing. */
async function cancelPendingQuantityIntents(tx: Tx, workspaceId: string, listingId: string): Promise<void> {
  await tx.update(operationIntents)
    .set({
      status: 'cancelled', lastError: 'superseded', completedAt: sql`now()`,
      result: sql`coalesce(${operationIntents.result}, '{}'::jsonb) || '{"outcome": {"code": "superseded"}}'::jsonb`, version: sql`${operationIntents.version} + 1`,
    })
    .where(and(eq(operationIntents.workspaceId, workspaceId), eq(operationIntents.listingId, listingId), eq(operationIntents.operationType, QUANTITY_OPERATION_TYPE), eq(operationIntents.status, 'pending')))
}

/**
 * ONE delist inside the CALLER'S transaction (task S02, the sale transaction): decide again under the listing lock, then intent + listing
 * state + critical job + audit, or nothing (`refused` / `already_requested` are returned, never thrown). Unlike `requestListingCommands`
 * it opens no transaction of its own and swallows no error: a failure propagates so that the caller's commit (the sale) and this job stay
 * atomic. `batchId` must be a uuid (the sale passes its order line id, so the jobs carry the sale as their correlation id).
 */
export async function requestDelistInTransaction(
  tx: Tx,
  input: { workspaceId: string; listingId: string; actor: AuditActor; reason: EndReason; batchId: string },
): Promise<TargetResult> {
  if (!UUID.test(input.batchId)) throw new ListingCommandError('invalid_input', 'batchId must be a uuid')
  if (!(END_REASONS as readonly string[]).includes(input.reason)) throw new ListingCommandError('invalid_input', 'unknown end reason')
  return queueOne(tx, { workspaceId: input.workspaceId, command: 'delist', targets: [], actor: input.actor, reason: input.reason, target: { listingId: input.listingId }, batchId: input.batchId })
}

/**
 * EXECUTE: queue the command for every target. Each target is decided and written in its OWN transaction (intent, listing desired and
 * operation state, the job of the account's queue, one audit event), so a refusal or an error on one target never touches another. The
 * result is per target, in input order. A repeated request (double click, retry of the HTTP call) finds the open intent of the same key
 * and returns `already_requested`: no second intent, no second job. An unexpected error on one target (its transaction rolled back)
 * is reported for that target as a refusal with the block `request_failed`; the other targets are unaffected.
 */
export async function requestListingCommands(db: Db, input: RequestListingCommandsInput): Promise<{ batchId: string; results: TargetResult[] }> {
  const targets = validateTargets(input.targets)
  const batchId = input.batchId ?? randomUUID()
  if (!UUID.test(batchId)) throw new ListingCommandError('invalid_input', 'batchId must be a uuid')
  if (input.reason !== undefined && !(END_REASONS as readonly string[]).includes(input.reason)) throw new ListingCommandError('invalid_input', 'unknown end reason')
  const results: TargetResult[] = []
  for (const target of targets) {
    try {
      results.push(await db.transaction((tx) => queueOne(tx, { ...input, target, batchId })))
    } catch {
      results.push(refusedResult(target.listingId, [{ code: 'request_failed' }]))
    }
  }
  return { batchId, results }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The worker's side

export type ClaimedIntent = {
  readonly id: string
  readonly workspaceId: string
  readonly operationKey: string
  readonly command: ListingCommand
  readonly listingId: string
  readonly revisionId: string | null
  readonly attempts: number
  /** The intent's `version` at the claim; every settlement is conditional on it (a later delivery that took over makes the old one a no-op). */
  readonly fence: number
  readonly priorStatus: 'pending' | 'uncertain' | 'in_progress'
  /** An earlier attempt got as far as the remote write without learning the outcome: READ the remote state before writing. */
  readonly writeMayHaveStarted: boolean
  readonly reason: EndReason | null
  readonly batchId: string | null
}

export type ClaimResult = { readonly kind: 'claimed'; readonly intent: ClaimedIntent } | { readonly kind: 'not_found' } | { readonly kind: 'closed'; readonly status: string } | { readonly kind: 'leased' }

type RequestInfo = { command?: ListingCommand; revisionId?: string | null; batchId?: string; reason?: EndReason | null; previous?: { desiredState?: 'active' | 'inactive'; operationState?: string; lastError?: string | null } }
const resultOf = (row: Pick<IntentRow, 'result'>): { request?: RequestInfo; writeStarted?: boolean; outcome?: { code: string | null } } => (row.result && typeof row.result === 'object' ? (row.result as never) : {})
const COMMAND_OF_TYPE = new Map<string, ListingCommand>(Object.entries(LISTING_COMMAND_TYPES).map(([command, type]) => [type, command as ListingCommand]))

/**
 * Takes the intent for one attempt (lease `LISTING_COMMAND_LEASE_MS`). `pending` and `uncertain` are claimable; `in_progress` only after
 * its lease ended (the earlier attempt crashed or hung). `succeeded`, `failed` and `cancelled` are closed: a redelivered job for them does nothing.
 */
export async function claimListingIntent(db: Db, workspaceId: string, intentId: string, leaseMs: number = LISTING_COMMAND_LEASE_MS): Promise<ClaimResult> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(operationIntents).where(and(eq(operationIntents.id, intentId), eq(operationIntents.workspaceId, workspaceId))).for('update')
    const command = row ? COMMAND_OF_TYPE.get(row.operationType) : undefined
    if (!row || !command || row.listingId === null) return { kind: 'not_found' }
    if (row.status === 'succeeded' || row.status === 'failed' || row.status === 'cancelled') return { kind: 'closed', status: row.status }
    if (row.status === 'in_progress') {
      const [live] = await tx.select({ live: sql<boolean>`${operationIntents.updatedAt} > clock_timestamp() - (${leaseMs} * interval '1 millisecond')` }).from(operationIntents).where(eq(operationIntents.id, intentId))
      if (live?.live) return { kind: 'leased' }
    }
    const result = resultOf(row)
    const [claimed] = await tx.update(operationIntents)
      .set({ status: 'in_progress', attempts: sql`${operationIntents.attempts} + 1`, version: sql`${operationIntents.version} + 1` })
      .where(eq(operationIntents.id, intentId)).returning({ version: operationIntents.version, attempts: operationIntents.attempts })
    return {
      kind: 'claimed',
      intent: {
        id: row.id, workspaceId, operationKey: row.operationKey, command, listingId: row.listingId, revisionId: row.revisionId, attempts: claimed!.attempts, fence: claimed!.version,
        priorStatus: row.status as ClaimedIntent['priorStatus'], writeMayHaveStarted: row.status !== 'pending' || result.writeStarted === true,
        reason: result.request?.reason ?? null, batchId: result.request?.batchId ?? null,
      },
    }
  })
}

/** Just before the remote write: records that an unknown outcome is now possible. Returns the new fence, or null when the claim was lost. */
export async function markWriteStarted(db: Db, intent: Pick<ClaimedIntent, 'id' | 'workspaceId' | 'fence'>): Promise<number | null> {
  const [row] = await db.update(operationIntents)
    .set({ result: sql`coalesce(${operationIntents.result}, '{}'::jsonb) || '{"writeStarted": true}'::jsonb`, version: sql`${operationIntents.version} + 1` })
    .where(and(eq(operationIntents.id, intent.id), eq(operationIntents.workspaceId, intent.workspaceId), eq(operationIntents.version, intent.fence), eq(operationIntents.status, 'in_progress')))
    .returning({ version: operationIntents.version })
  return row?.version ?? null
}

export type SettleInput = {
  readonly intent: Pick<ClaimedIntent, 'id' | 'workspaceId' | 'listingId' | 'revisionId' | 'command' | 'batchId' | 'fence'>
  readonly settlement: Settlement
  /** The remote listing as confirmed by the marketplace (success, or a read after a stale revision). */
  readonly remote?: RemoteObservation | null
}
export type SettleResult = { readonly settled: false } | { readonly settled: true; readonly intentStatus: string; readonly delistIntentId: string | null }

/**
 * Writes the outcome in ONE transaction, conditional on the fence: intent status and code, the listing's operation, desired and observed
 * state, remote ids and revision, the published revision, the product status (confirmed events only), the audit event, and, when the
 * last unit sold while a publish or update was in flight, the delist that withdraws the listing at once. `settled: false` means another
 * delivery owns the intent now and nothing was written.
 */
export async function settleListingIntent(db: Db, input: SettleInput): Promise<SettleResult> {
  const { intent, settlement, remote } = input
  return db.transaction(async (tx) => {
    const [locked] = await tx.select().from(listings).where(and(eq(listings.id, intent.listingId), eq(listings.workspaceId, intent.workspaceId))).for('update')
    const [row] = await tx.select().from(operationIntents).where(and(eq(operationIntents.id, intent.id), eq(operationIntents.workspaceId, intent.workspaceId)))
    if (!locked || !row || row.version !== intent.fence || row.status !== 'in_progress') return { settled: false }
    const terminal = settlement.intentStatus === 'succeeded' || settlement.intentStatus === 'failed'
    const writeStarted = settlement.intentStatus === 'uncertain'
    await tx.update(operationIntents).set({
      status: settlement.intentStatus, lastError: settlement.code, completedAt: terminal ? sql`now()` : null,
      result: sql`coalesce(${operationIntents.result}, '{}'::jsonb) || ${JSON.stringify({ writeStarted, outcome: { code: settlement.code } })}::jsonb`,
      version: sql`${operationIntents.version} + 1`,
    }).where(eq(operationIntents.id, intent.id))

    const previous = resultOf(row).request?.previous
    const patch: Partial<typeof listings.$inferInsert> = { version: sql`${listings.version} + 1` as never }
    const success = settlement.intentStatus === 'succeeded'
    if (success && remote) {
      patch.desiredState = intent.command === 'delist' ? 'inactive' : 'active'
      patch.externalListingId = remote.listingId
      patch.externalOfferId = remote.offerId
      patch.remoteRevision = remote.remoteRevision
      patch.observedQuantity = remote.quantity
      patch.externalUrl = remote.url
      patch.lastObservedAt = sql`now()` as never
      if (intent.command !== 'delist') {
        patch.publishedRevisionId = intent.revisionId
        if (intent.command === 'publish' || locked.publishedAt === null) patch.publishedAt = remote.publishedAt ? new Date(remote.publishedAt) : (sql`now()` as never)
      }
    } else if (success && intent.command === 'delist') {
      patch.desiredState = 'inactive' // nothing to withdraw (the remote listing is already gone): the withdrawal is done, no remote data to record
    } else if (settlement.listing.desired === 'revert' && previous?.desiredState) {
      patch.desiredState = previous.desiredState
    }
    if (settlement.listing.operationState) patch.operationState = settlement.listing.operationState
    if (settlement.listing.observedState) patch.observedState = settlement.listing.observedState
    if (settlement.listing.drift !== null) patch.drift = settlement.listing.drift
    if (settlement.intentStatus !== 'pending') patch.lastError = settlement.listing.lastError
    await tx.update(listings).set(patch).where(eq(listings.id, intent.listingId))

    let delistIntentId: string | null = null
    if (success && !remote && intent.command === 'delist') {
      await afterConfirmed(tx, intent.workspaceId, locked, 'delist')
      await notifyWithdrawn(tx, intent.workspaceId, locked.productId, resultOf(row).request)
    }
    if (success && remote) {
      for (const [refType, reference] of [['listing_id', remote.listingId], ['offer_id', remote.offerId]] as const) {
        if (reference) await tx.insert(listingExternalRefs).values({ workspaceId: intent.workspaceId, listingId: intent.listingId, accountId: locked.accountId, refType, reference }).onConflictDoNothing()
      }
      await afterConfirmed(tx, intent.workspaceId, locked, intent.command)
      if (intent.command === 'delist') await notifyWithdrawn(tx, intent.workspaceId, locked.productId, resultOf(row).request)
    }
    // Task S03: whenever a publish or update CLOSES (confirmed or failed) on a listing whose product has nothing available, the sale that emptied the stock could not
    // queue its delist (this command was open on the listing: `operation_in_progress`). The withdrawal is queued here, in the settlement's transaction, and planned
    // against the settled state: nothing is queued for a listing that is not live (a refused publish of a draft, an ended listing).
    if ((settlement.intentStatus === 'succeeded' || settlement.intentStatus === 'failed') && intent.command !== 'delist') {
      const [stock] = await tx.select({ onHand: products.onHand, reserved: products.reserved }).from(products).where(eq(products.id, locked.productId))
      if (stock && needsImmediateDelist(intent.command, stock.onHand - stock.reserved)) {
        const queued = await queueOne(tx, { workspaceId: intent.workspaceId, command: 'delist', targets: [], actor: { type: 'worker' }, reason: 'out_of_stock', target: { listingId: intent.listingId }, batchId: intent.batchId ?? randomUUID() })
        delistIntentId = queued.decision === 'queued' ? queued.intentId : null
      }
    }
    await recordAudit(tx, {
      workspaceId: intent.workspaceId, actor: { type: 'worker' }, source: 'worker', action: `listing.${intent.command}_${settlement.intentStatus}`, targetType: 'listing', targetId: intent.listingId,
      change: { intentId: intent.id, code: settlement.code, delistQueued: delistIntentId !== null }, correlationId: intent.batchId,
    })
    return { settled: true, intentStatus: settlement.intentStatus, delistIntentId }
  })
}

/**
 * A CONFIRMED withdrawal that a stock shortage caused (a sale, a manual sale: reason `sold_elsewhere` / `out_of_stock`) notifies the owner, once per product and
 * batch (dedup key). An owner's own delist does not. Best effort: a deterministic notification error is swallowed in a savepoint so it can never undo the settlement.
 */
async function notifyWithdrawn(tx: Tx, workspaceId: string, productId: string, request: RequestInfo | undefined): Promise<void> {
  if (request?.reason !== 'sold_elsewhere' && request?.reason !== 'out_of_stock') return
  const batchId = request.batchId
  if (typeof batchId !== 'string' || !UUID.test(batchId)) return
  try {
    await tx.transaction((savepoint) => enqueueNotification(savepoint, { workspaceId, kind: 'listing_withdrawn', params: { productId, batchId }, severity: 'warning', correlationId: batchId }))
  } catch (error) {
    if (!(error instanceof NotificationStoreError) && !(error instanceof NotificationError)) throw error
  }
}

/** Confirmed remote state moves the product: first confirmed active listing -> LISTED; no listing left that is or may be live -> UNLISTED. An illegal transition writes nothing. */
async function afterConfirmed(tx: Tx, workspaceId: string, listing: ListingRow, command: ListingCommand): Promise<void> {
  if (command !== 'delist') {
    await transitionProductStatus(tx, { workspaceId, productId: listing.productId, event: { type: 'listing_confirmed_active' } })
    return
  }
  const [live] = await tx.select({ n: sql<number>`count(*)::int` }).from(listings)
    .where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, listing.productId), ne(listings.id, listing.id), inArray(listings.observedState, ['active', 'unknown', 'draft'])))
  if ((live?.n ?? 0) > 0) return
  const [stock] = await tx.select({ onHand: products.onHand, reserved: products.reserved }).from(products).where(eq(products.id, listing.productId))
  await transitionProductStatus(tx, { workspaceId, productId: listing.productId, event: { type: 'all_listings_confirmed_inactive', stockAvailable: (stock?.onHand ?? 0) - (stock?.reserved ?? 0) > 0 } })
}

/**
 * Stores what a READ of the remote listing showed (after a stale revision, or while reconciling an unknown outcome): observed state,
 * quantity, URL and the provider revision. Nothing else changes; `drift` is set only when given. `remote: null` records that it is gone.
 */
export async function recordRemoteObservation(
  db: Db,
  input: { workspaceId: string; listingId: string; remote: RemoteObservation | null; drift?: boolean },
): Promise<void> {
  const set: Partial<typeof listings.$inferInsert> = { lastObservedAt: sql`now()` as never, version: sql`${listings.version} + 1` as never }
  if (input.remote) {
    set.observedState = input.remote.state
    set.observedQuantity = input.remote.quantity
    set.externalUrl = input.remote.url
    set.remoteRevision = input.remote.remoteRevision
  } else set.observedState = 'unknown'
  if (input.drift !== undefined) set.drift = input.drift
  await db.update(listings).set(set).where(and(eq(listings.id, input.listingId), eq(listings.workspaceId, input.workspaceId)))
}

/** The photos of a revision as the adapter's draft wants them (id, mime, bytes), in the payload's order; videos and unfinished rows are skipped. */
export async function readDraftMedia(db: DbOrTx, workspaceId: string, productId: string, imageIds: readonly string[]): Promise<{ imageId: string; mimeType: string; bytes: number }[]> {
  if (imageIds.length === 0) return []
  const rows = await db.select({ id: productImages.id, mime: productImages.mime, bytes: productImages.bytes }).from(productImages)
    .where(and(eq(productImages.workspaceId, workspaceId), eq(productImages.productId, productId), inArray(productImages.id, [...imageIds]), eq(productImages.mediaKind, 'image'), eq(productImages.uploadState, 'uploaded')))
  const byId = new Map(rows.map((r) => [r.id, r]))
  return imageIds.flatMap((id) => { const r = byId.get(id); return r ? [{ imageId: r.id, mimeType: r.mime, bytes: r.bytes }] : [] })
}

export type BatchResultRow = {
  readonly intentId: string
  readonly listingId: string | null
  readonly command: ListingCommand | null
  readonly status: string
  readonly code: string | null
  readonly attempts: number
  readonly completedAt: Date | null
}

/** Per-target outcomes of a batch (the durable batch id the request returned), oldest first. */
export async function listBatchResults(db: DbOrTx, workspaceId: string, batchId: string): Promise<BatchResultRow[]> {
  if (!UUID.test(batchId)) return []
  const rows = await db.select().from(operationIntents)
    .where(and(eq(operationIntents.workspaceId, workspaceId), sql`${operationIntents.result} #>> '{request,batchId}' = ${batchId}`))
    .orderBy(asc(operationIntents.createdAt), asc(operationIntents.id))
  return rows.map((r) => ({ intentId: r.id, listingId: r.listingId, command: COMMAND_OF_TYPE.get(r.operationType) ?? null, status: r.status, code: r.lastError, attempts: r.attempts, completedAt: r.completedAt }))
}
