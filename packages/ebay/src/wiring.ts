// What the web and the worker share to wire the eBay provider (task E02): the keysets from the environment, a fetch that can reach only eBay's API hosts,
// and the parsers for the persistent idempotency records. Pure: the caller hands in the environment, the real fetch and the database-backed stores.
import { remoteListingSchema } from '@marketplace/integrations'
import { z } from 'zod'
import type { EbayKeysets } from './adapter.ts'
import { EBAY_API_HOSTS, EBAY_IDENTITY_HOSTS, type EbayKeyset, type FetchLike } from './http.ts'

export type { EbayKeyset } from './http.ts'
export type { EbayKeysets } from './adapter.ts'

const NAMES = {
  sandbox: ['EBAY_SANDBOX_CLIENT_ID', 'EBAY_SANDBOX_CLIENT_SECRET', 'EBAY_SANDBOX_RUNAME'],
  production: ['EBAY_PRODUCTION_CLIENT_ID', 'EBAY_PRODUCTION_CLIENT_SECRET', 'EBAY_PRODUCTION_RUNAME'],
} as const
export const EBAY_ENV_NAMES: readonly string[] = [...NAMES.sandbox, ...NAMES.production]

// The shape of an App ID, a Cert ID and a RuName is NOT documented ([U], docs/ebay-adapter.md): these are guesses (printable ASCII without spaces, bounded)
// that only keep an obviously broken value (a space, a quote, a newline) out of a header or a URL.
const SHAPE = /^[\x21-\x7e]{8,200}$/

/**
 * The keysets from the environment, per environment ALL THREE variables or none. No variable at all: eBay is not wired and the catalog does not offer it
 * (`undefined`). A partial set or a value of the wrong shape throws an error that NAMES the variables and never echoes a value.
 */
export function ebayKeysetsFromEnv(env: Readonly<Record<string, string | undefined>>): EbayKeysets | undefined {
  const out: { sandbox?: EbayKeyset; production?: EbayKeyset } = {}
  for (const environment of ['sandbox', 'production'] as const) {
    const names = NAMES[environment]
    const values = names.map((n) => (env[n] ?? '').trim())
    if (values.every((v) => v === '')) continue
    if (environment === 'production' && !EBAY_PRODUCTION_ENABLED) {
      const set = names.filter((_, i) => values[i] !== '')
      throw new Error(`${set.join(', ')} must not be set: eBay production is not enabled until task E05 (account-deletion notifications) is built`)
    }
    if (values.some((v) => v === '')) throw new Error(`${names.join(', ')} must all be set together`)
    names.forEach((n, i) => {
      if (!SHAPE.test(values[i] as string)) throw new Error(`${n} must be 8 to 200 printable characters without spaces`)
    })
    out[environment] = { clientId: values[0] as string, clientSecret: values[1] as string, ruName: values[2] as string }
  }
  return out.sandbox || out.production ? out : undefined
}

/** eBay wants a compliant account-deletion notification endpoint before the first Production call. E05 flips this when the deletion endpoint exists. */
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
