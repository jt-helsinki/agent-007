// What the web and the worker share to wire the eBay provider (task E02): the keysets from the environment, a fetch that can reach only eBay's API hosts,
// and the parsers for the persistent idempotency records. Pure: the caller hands in the environment, the real fetch and the database-backed stores.
import { remoteListingSchema } from '@marketplace/integrations'
import { z } from 'zod'
import type { EbayKeysets } from './adapter.ts'
import { EBAY_API_HOSTS, EBAY_IDENTITY_HOSTS, type EbayKeyset, type FetchLike } from './http.ts'

export type { EbayKeyset } from './http.ts'
export type { EbayKeysets } from './adapter.ts'

// eBay's own names: App ID (the OAuth client id), Cert ID (the client secret) and the RuName. The Dev ID is not needed for OAuth and is ignored.
const NAMES = ['EBAY_APP_ID', 'EBAY_CERT_ID', 'EBAY_RUNAME'] as const
export const EBAY_ENV_NAMES: readonly string[] = NAMES

// The shape of an App ID, a Cert ID and a RuName is NOT documented ([U], docs/ebay-adapter.md): these are guesses (printable ASCII without spaces, bounded)
// that only keep an obviously broken value (a space, a quote, a newline) out of a header or a URL.
const SHAPE = /^[\x21-\x7e]{8,200}$/

/**
 * The keyset from the environment: all three variables or none. No variable at all: eBay is not wired and the catalog does not offer it (`undefined`).
 * A partial set or a value of the wrong shape throws an error that NAMES the variables and never echoes a value. The environment comes from the App ID:
 * eBay writes `-SBX-` into a Sandbox App ID and `-PRD-` into a Production one ([U], docs/ebay-adapter.md); anything else is refused rather than guessed.
 */
export function ebayKeysetsFromEnv(env: Readonly<Record<string, string | undefined>>): EbayKeysets | undefined {
  const values = NAMES.map((n) => (env[n] ?? '').trim())
  if (values.every((v) => v === '')) return undefined
  if (values.some((v) => v === '')) throw new Error(`${NAMES.join(', ')} must all be set together`)
  NAMES.forEach((n, i) => {
    if (!SHAPE.test(values[i] as string)) throw new Error(`${n} must be 8 to 200 printable characters without spaces`)
  })
  const appId = values[0] as string
  const environment = /-SBX-/i.test(appId) ? 'sandbox' : /-PRD-/i.test(appId) ? 'production' : undefined
  if (environment === undefined) throw new Error('EBAY_APP_ID is neither a Sandbox nor a Production App ID (eBay writes -SBX- or -PRD- into it)')
  if (environment === 'production' && !EBAY_PRODUCTION_ENABLED) {
    throw new Error('EBAY_APP_ID is a Production App ID: eBay production is switched off (eBay keeps a Production keyset disabled until the app subscribes to account-deletion notifications or opts out, and neither is done; owner decision #170)')
  }
  return { [environment]: { clientId: appId, clientSecret: values[1] as string, ruName: values[2] as string } }
}

/** eBay keeps a Production keyset disabled until the app subscribes to account-deletion notifications or opts out. Neither is done and the owner decided not to build the endpoint (#170), so this stays false; flip it only after one of the two. */
export const EBAY_PRODUCTION_ENABLED = false

const ORIGINS: ReadonlySet<string> = new Set([...Object.values(EBAY_API_HOSTS), ...Object.values(EBAY_IDENTITY_HOSTS)])

/**
 * A fetch that can reach the eBay API hosts the adapter uses and nothing else, and never follows a redirect: every call carries a bearer token (and the token
 * endpoint the keyset), so a redirect to another host would hand them over. https only, no user info, no port. The base URL is never read from the environment.
 */
export function createEbayFetch(inner: (input: string, init: RequestInit) => Promise<Response> = (input, init) => fetch(input, init)): FetchLike {
  return (input, init) => {
    let url: URL
    try {
      url = new URL(input)
    } catch {
      throw new Error('eBay request refused: not a URL')
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || !ORIGINS.has(url.origin)) throw new Error('eBay request refused: only the eBay API hosts are reachable')
    return inner(url.href, { ...init, redirect: 'error' })
  }
}

/** The record of an applied write (`IdempotencyStore`). A row of another shape is treated as absent. */
const recordedSchema = z.strictObject({ fingerprint: z.string().min(1).max(200), listing: remoteListingSchema })
export const parseRecordedOutcome = (value: unknown): z.infer<typeof recordedSchema> | undefined => {
  const parsed = recordedSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** The record of a create that got as far as an offer id (`PendingCreateStore`). An offer id is digits ([D] examples), bounded here. */
const pendingCreateSchema = z.strictObject({ fingerprint: z.string().min(1).max(200), id: z.string().regex(/^[0-9]{1,30}$/) })
export const parsePendingCreate = (value: unknown): z.infer<typeof pendingCreateSchema> | undefined => {
  const parsed = pendingCreateSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}
