// Normalised results and errors (task M01). Every adapter operation returns `Result<T>`; it never throws for provider or user
// problems. The error code vocabulary is CLOSED: the core decides retry, reconcile, re-authorise and owner messaging from the
// code and the two flags alone, never from provider text. `timeout_after_write` means the write MAY have happened: the outcome is
// UNKNOWN and must be reconciled before anything is retried (a blind retry could publish a listing twice or sell stock twice).
import { z } from 'zod'
import { machineCodeSchema, remoteIdSchema } from './common.ts'
import { MAX_MESSAGE_LENGTH, redactText } from './redact.ts'

export const ADAPTER_ERROR_CODES = [
  'auth_expired',
  'rate_limited',
  'validation_rejected',
  'not_found',
  'conflict',
  'stale_revision',
  'duplicate',
  'timeout_after_write',
  'unavailable',
  'unsupported_capability',
  'internal',
] as const
export type AdapterErrorCode = (typeof ADAPTER_ERROR_CODES)[number]

/**
 * What each code means for the caller. `retryable`: the SAME request may be repeated unchanged after a delay (the idempotency key
 * makes a repeat safe). `outcomeUnknown`: a write may or may not have happened; reconcile first. `internal` is the only code whose
 * `outcomeUnknown` is chosen by the producer (true for a write that failed in an unexpected place).
 */
export const ADAPTER_ERROR_FLAGS: Readonly<Record<AdapterErrorCode, { readonly retryable: boolean; readonly outcomeUnknown: boolean | 'producer' }>> = {
  auth_expired: { retryable: false, outcomeUnknown: false }, // refresh the token (or ask the owner to reconnect), then repeat
  rate_limited: { retryable: true, outcomeUnknown: false }, // honour retryAfterSeconds
  validation_rejected: { retryable: false, outcomeUnknown: false }, // the data is wrong: fix it
  not_found: { retryable: false, outcomeUnknown: false },
  conflict: { retryable: false, outcomeUnknown: false }, // remote state differs in a way the request did not expect
  stale_revision: { retryable: false, outcomeUnknown: false }, // expectedRemoteRevision no longer matches: re-read, then decide
  duplicate: { retryable: false, outcomeUnknown: false }, // the remote object already exists (existingRef when known)
  timeout_after_write: { retryable: false, outcomeUnknown: true }, // reconcile; NEVER blindly retry
  unavailable: { retryable: true, outcomeUnknown: false }, // provider down or refusing before processing (a write that may have been processed is timeout_after_write)
  unsupported_capability: { retryable: false, outcomeUnknown: false },
  internal: { retryable: false, outcomeUnknown: 'producer' },
}

export const isAdapterErrorCode = (value: unknown): value is AdapterErrorCode =>
  typeof value === 'string' && (ADAPTER_ERROR_CODES as readonly string[]).includes(value)

export const ISSUE_SEVERITIES = ['error', 'warning', 'info'] as const
export type IssueSeverity = (typeof ISSUE_SEVERITIES)[number]

/** A field-level finding for the listing matrix. `path` addresses the draft ("title", "images[2].mimeType", "attributes.colour"). */
export const validationIssueSchema = z.strictObject({
  path: z.string().min(1).max(200).regex(/^[A-Za-z0-9_.[\]$-]+$/),
  code: machineCodeSchema,
  severity: z.enum(ISSUE_SEVERITIES),
  message: z.string().min(1).max(MAX_MESSAGE_LENGTH),
})
export type ValidationIssue = z.infer<typeof validationIssueSchema>

export const MAX_ISSUES = 100

const baseShape = {
  message: z.string().min(1).max(MAX_MESSAGE_LENGTH),
  retryable: z.boolean(),
  outcomeUnknown: z.boolean(),
  /** Provider's own short code, redacted, for the audit trail only; never branch on it. */
  providerCode: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
}

export const adapterErrorSchema = z
  .strictObject({
    code: z.enum(ADAPTER_ERROR_CODES),
    ...baseShape,
    retryAfterSeconds: z.number().int().min(0).max(86_400).optional(),
    issues: z.array(validationIssueSchema).min(1).max(MAX_ISSUES).optional(),
    currentRemoteRevision: remoteIdSchema.optional(),
    existingRemoteId: remoteIdSchema.optional(),
  })
  .superRefine((e, ctx) => {
    const flags = ADAPTER_ERROR_FLAGS[e.code]
    const fail = (message: string, path: string[]) => ctx.addIssue({ code: 'custom', message, path })
    if (e.retryable !== flags.retryable) fail(`${e.code} must have retryable=${flags.retryable}`, ['retryable'])
    if (flags.outcomeUnknown !== 'producer' && e.outcomeUnknown !== flags.outcomeUnknown) fail(`${e.code} must have outcomeUnknown=${flags.outcomeUnknown}`, ['outcomeUnknown'])
    if (e.code === 'validation_rejected' && !e.issues) fail('validation_rejected needs field issues', ['issues'])
    if (e.code !== 'validation_rejected' && e.issues) fail('only validation_rejected carries issues', ['issues'])
    if (e.retryAfterSeconds !== undefined && e.code !== 'rate_limited' && e.code !== 'unavailable') fail('retryAfterSeconds only on rate_limited or unavailable', ['retryAfterSeconds'])
    if (e.code === 'rate_limited' && e.retryAfterSeconds === undefined) fail('rate_limited needs retryAfterSeconds', ['retryAfterSeconds'])
    if (e.currentRemoteRevision !== undefined && e.code !== 'stale_revision' && e.code !== 'conflict') fail('currentRemoteRevision only on stale_revision or conflict', ['currentRemoteRevision'])
    if (e.existingRemoteId !== undefined && e.code !== 'duplicate') fail('existingRemoteId only on duplicate', ['existingRemoteId'])
  })

export type AdapterError = {
  readonly code: AdapterErrorCode
  readonly message: string
  readonly retryable: boolean
  readonly outcomeUnknown: boolean
  readonly providerCode?: string
  readonly retryAfterSeconds?: number
  readonly issues?: readonly ValidationIssue[]
  readonly currentRemoteRevision?: string
  readonly existingRemoteId?: string
}

export type AdapterErrorDetails = {
  readonly message?: string
  readonly providerCode?: string
  readonly retryAfterSeconds?: number
  readonly issues?: readonly ValidationIssue[]
  readonly currentRemoteRevision?: string
  readonly existingRemoteId?: string
  /** Only honoured for `internal`: a write that failed in an unexpected place. */
  readonly outcomeUnknown?: boolean
}

const DEFAULT_MESSAGES: Readonly<Record<AdapterErrorCode, string>> = {
  auth_expired: 'The marketplace authorisation has expired or was revoked.',
  rate_limited: 'The marketplace is rate limiting requests.',
  validation_rejected: 'The marketplace rejected the listing data.',
  not_found: 'The remote object was not found.',
  conflict: 'The remote object is in a state that conflicts with the request.',
  stale_revision: 'The remote object changed since it was last read.',
  duplicate: 'The remote object already exists.',
  timeout_after_write: 'The marketplace did not answer in time; the write may have been applied and must be reconciled.',
  unavailable: 'The marketplace is temporarily unavailable.',
  unsupported_capability: 'This marketplace does not support the operation.',
  internal: 'The adapter failed unexpectedly.',
}

/**
 * Builds a normalised error. Flags come from the code table, the message is ALWAYS redacted and bounded, and every optional field is
 * sanitised. Throws only for a programming mistake (details that do not fit the code, such as `issues` on `not_found`), never for
 * provider data: pass provider text only as `message` or `providerCode` and it is masked.
 */
export function adapterError(code: AdapterErrorCode, details: AdapterErrorDetails = {}): AdapterError {
  const flags = ADAPTER_ERROR_FLAGS[code]
  const message = redactText(details.message ?? DEFAULT_MESSAGES[code]) || DEFAULT_MESSAGES[code]
  const providerCode = details.providerCode === undefined ? undefined : redactText(details.providerCode, 64).replace(/[^A-Za-z0-9_.:-]/g, '_') || undefined
  const issues = details.issues?.map((i) => ({ ...i, message: redactText(i.message) || 'See the field.' }))
  const candidate = {
    code,
    message,
    retryable: flags.retryable,
    outcomeUnknown: flags.outcomeUnknown === 'producer' ? details.outcomeUnknown === true : flags.outcomeUnknown,
    ...(providerCode === undefined ? {} : { providerCode }),
    ...(details.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: Math.min(86_400, Math.max(0, Math.ceil(details.retryAfterSeconds))) }),
    ...(issues === undefined ? {} : { issues }),
    ...(details.currentRemoteRevision === undefined ? {} : { currentRemoteRevision: details.currentRemoteRevision }),
    ...(details.existingRemoteId === undefined ? {} : { existingRemoteId: details.existingRemoteId }),
  }
  // rate_limited without a hint: assume one minute rather than refuse (providers do not always send one).
  const withDefaults = code === 'rate_limited' && candidate.retryAfterSeconds === undefined ? { ...candidate, retryAfterSeconds: 60 } : candidate
  const parsed = adapterErrorSchema.safeParse(withDefaults)
  if (!parsed.success) throw new TypeError(`invalid adapter error details for ${code}: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`)
  return parsed.data as AdapterError
}

/** Converts anything thrown into an `internal` error without leaking its message beyond the redacted, bounded text. */
export function adapterErrorFromUnknown(thrown: unknown, opts: { readonly write?: boolean } = {}): AdapterError {
  const name = thrown instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(thrown.name) ? thrown.name : 'Error'
  const text = thrown instanceof Error ? thrown.message : typeof thrown === 'string' ? thrown : ''
  return adapterError('internal', { message: `${name}: ${text || 'no message'}`, outcomeUnknown: opts.write === true })
}

export type Ok<T> = { readonly ok: true; readonly value: T }
export type Err = { readonly ok: false; readonly error: AdapterError }
export type Result<T> = Ok<T> | Err

export const ok = <T>(value: T): Ok<T> => ({ ok: true, value })
export const err = (code: AdapterErrorCode, details?: AdapterErrorDetails): Err => ({ ok: false, error: adapterError(code, details) })
export const failure = (error: AdapterError): Err => ({ ok: false, error })

/** The result envelope as a schema. `value` is checked by the operation's own schema. */
export const resultSchema = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), value }), z.strictObject({ ok: z.literal(false), error: adapterErrorSchema })])

/** What the core does next, from the error alone. The decision table the command layer (M05) uses. */
export type ErrorAction = 'retry_later' | 'reconcile' | 'refresh_auth' | 'fix_data' | 'reread' | 'give_up'
export function actionForError(error: Pick<AdapterError, 'code' | 'retryable' | 'outcomeUnknown'>): ErrorAction {
  if (error.outcomeUnknown) return 'reconcile' // checked first: never retry a write whose outcome is unknown
  switch (error.code) {
    case 'auth_expired': return 'refresh_auth'
    case 'validation_rejected': return 'fix_data'
    case 'stale_revision':
    case 'conflict':
    case 'duplicate':
    case 'not_found': return 'reread'
    default: return error.retryable ? 'retry_later' : 'give_up'
  }
}
