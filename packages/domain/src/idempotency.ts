// Deterministic idempotency keys for the unique indexes of the schema. No randomness, no clock: the same inputs always build the
// same key, so a retry, a replayed webhook or a second poll maps onto the row that already exists.
//
// FORMAT: `<family>:v1:<kind>:<segment>:<segment>...`. Every variable part is a SEGMENT, percent-encoded so that it contains only
// A-Z a-z 0-9 . _ ~ - and `%XX`. The delimiter `:` can therefore never occur inside a segment, and the encoding is injective, so
// two different inputs can never build the same key. Keys are at most MAX_KEY_LENGTH characters (a longer one is an error, never
// truncated: truncation would reintroduce collisions). The `v1` is bumped only if a format must change.
import { hasLoneSurrogate, hashCanonical, type CanonicalValue } from './canonical.ts'
import { MOVEMENT_REASONS } from './values.ts'

export const MAX_KEY_LENGTH = 255

export class IdempotencyKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IdempotencyKeyError'
  }
}

/** Percent-encodes everything outside the unreserved set, including the UTF-8 bytes of non-ASCII text. Empty input is refused. */
export function keySegment(input: string): string {
  if (typeof input !== 'string' || input.length === 0) throw new IdempotencyKeyError('a key segment must be a non-empty string')
  if (hasLoneSurrogate(input)) throw new IdempotencyKeyError('a key segment must be well-formed Unicode (no lone surrogates)')
  let out = ''
  for (const byte of new TextEncoder().encode(input)) {
    const ch = String.fromCharCode(byte)
    out += /[A-Za-z0-9._~-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

function build(parts: readonly string[]): string {
  const key = parts.join(':')
  if (key.length > MAX_KEY_LENGTH) throw new IdempotencyKeyError(`key longer than ${MAX_KEY_LENGTH} characters`)
  return key
}

/** The transitions of one order line that move stock; each applies at most once. */
export const SALE_TRANSITIONS = ['reservation', 'reservation_release', 'reservation_to_sale', 'sale', 'cancellation', 'return_restock'] as const
export type SaleTransition = (typeof SALE_TRANSITIONS)[number]

/** Transitions that may repeat for one line (a partial cancellation or refund per provider event) and therefore take a discriminator. */
const REPEATABLE_TRANSITIONS: readonly SaleTransition[] = ['cancellation', 'return_restock']

/**
 * `inventory_movements.idempotency_key` for a movement caused by an order line: `mov:v1:line:<orderLineId>:<transition>` and, for
 * `cancellation` and `return_restock` only, an optional last segment `:<discriminator>` (the provider's cancellation or refund
 * event id) so two partial cancellations of one line get different keys; without it the second would be dropped as a replay.
 * Deduplicates "per source line AND transition" (architecture section 6): a repeated webhook or poll for the same line and
 * transition finds the first movement, while a line that is reserved and later sold has two different keys.
 */
export function orderLineMovementKey(input: { readonly orderLineId: string; readonly transition: SaleTransition; readonly discriminator?: string }): string {
  if (!(SALE_TRANSITIONS as readonly string[]).includes(input.transition)) throw new IdempotencyKeyError(`unknown transition ${input.transition}`)
  const parts = ['mov', 'v1', 'line', keySegment(input.orderLineId), input.transition]
  if (input.discriminator !== undefined) {
    if (!REPEATABLE_TRANSITIONS.includes(input.transition)) throw new IdempotencyKeyError(`transition ${input.transition} takes no discriminator`)
    parts.push(keySegment(input.discriminator))
  }
  return build(parts)
}

/**
 * Key for a movement that no order line caused (initial stock, manual adjustment, correction): `mov:v1:cmd:<reason>:<clientKey>`.
 * `clientKey` is the idempotency key the command (UI action, import row) supplied; it must be generated once per user intent
 * (for example a UUID created when a form opens) and resent unchanged on retry.
 */
export function commandMovementKey(input: { readonly reason: (typeof MOVEMENT_REASONS)[number]; readonly clientKey: string }): string {
  if (!(MOVEMENT_REASONS as readonly string[]).includes(input.reason)) throw new IdempotencyKeyError(`unknown movement reason ${input.reason}`)
  return build(['mov', 'v1', 'cmd', input.reason, keySegment(input.clientKey)])
}

/**
 * `incoming_events.event_key`: `evt:v1:<kind>:<externalId>` or with a version `evt:v1:<kind>:<externalId>:<externalVersion>`, where
 * `kind` is the provider's event or topic name and `externalVersion` is the provider's revision of the same object (for example an
 * order's last-modified marker). The table's unique index adds workspace, source and account around it.
 */
export function eventDedupKey(input: { readonly kind: string; readonly externalId: string; readonly externalVersion?: string }): string {
  const parts = ['evt', 'v1', keySegment(input.kind), keySegment(input.externalId)]
  if (input.externalVersion !== undefined) parts.push(keySegment(input.externalVersion))
  return build(parts)
}

/**
 * `operation_intents.operation_key`: `op:v1:<operationType>:<targetType>:<targetId>:<discriminator>`. The discriminator says WHICH
 * attempt at the same target is meant, so a retry of the same publish (same revision) reuses the key while a later publish of a new
 * revision, or a delist after a different sale, gets its own. Use the revision id for publish and update, and the movement or order
 * line key for a delist caused by a sale.
 */
export function operationIntentKey(input: {
  readonly operationType: string
  readonly targetType: string
  readonly targetId: string
  readonly discriminator: string
}): string {
  return build(['op', 'v1', keySegment(input.operationType), keySegment(input.targetType), keySegment(input.targetId), keySegment(input.discriminator)])
}

export type AiInput = {
  /** SHA-256 of each image, in the order they are sent to the model (order matters to the model, so it matters to the key). */
  readonly imageHashes: readonly string[]
  readonly title: string | null
  readonly notes: string | null
  /** Facts the owner confirmed (never overwritten by AI); key order does not matter. */
  readonly confirmedFacts: { readonly [key: string]: CanonicalValue | undefined }
}

/** `ai_generations.input_hash`: SHA-256 of the canonical JSON of the AI-visible input. The same input always gives the same hash. */
export const aiInputHash = (input: AiInput): string =>
  hashCanonical({ v: 1, imageHashes: [...input.imageHashes], title: input.title, notes: input.notes, confirmedFacts: input.confirmedFacts })

/**
 * The scope of "one structured call per unchanged input", mirroring the unique index `ai_generations_one_active_per_input`:
 * `ai:v1:<workspaceId>:<productId>:<inputHash>:<provider>:<model>:<promptVersion>:<schemaVersion>`. Changing the model, prompt or
 * schema version, or any AI-visible input, opens a new scope; nothing else does.
 */
export function aiInputScopeKey(input: {
  readonly workspaceId: string
  readonly productId: string
  readonly inputHash: string
  readonly provider: string
  readonly model: string
  readonly promptVersion: string
  readonly schemaVersion: number
}): string {
  if (!Number.isSafeInteger(input.schemaVersion) || input.schemaVersion < 1) throw new IdempotencyKeyError('schemaVersion must be a positive integer')
  return build([
    'ai', 'v1', keySegment(input.workspaceId), keySegment(input.productId), keySegment(input.inputHash),
    keySegment(input.provider), keySegment(input.model), keySegment(input.promptVersion), String(input.schemaVersion),
  ])
}
