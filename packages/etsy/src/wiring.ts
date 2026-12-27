// What the web and the worker share to wire the Etsy provider (task E04a, decision #131): the app key from the environment, a fetch that can reach only Etsy,
// and the parsers for the persistent idempotency records. Pure: the caller hands in the environment, the real fetch and the database-backed stores.
import { remoteListingSchema } from '@marketplace/integrations'
import { z } from 'zod'
import type { EtsyAppKey, FetchLike } from './http.ts'

export const ETSY_API_KEY_ENV = 'ETSY_API_KEY'
export const ETSY_SHARED_SECRET_ENV = 'ETSY_SHARED_SECRET'
export const ETSY_API_ORIGIN = 'https://api.etsy.com'

const KEY_FORMAT = /^[A-Za-z0-9_-]{8,128}$/

/**
 * The Etsy app key (keystring and shared secret of a registered app) from the environment. Neither set: Etsy is not wired and the catalog does not offer it.
 * One without the other, or a value of the wrong shape, throws an error that NAMES the variable and never echoes a value.
 */
export function etsyAppKeyFromEnv(env: Readonly<Record<string, string | undefined>>): EtsyAppKey | undefined {
  const keystring = (env[ETSY_API_KEY_ENV] ?? '').trim()
  const sharedSecret = (env[ETSY_SHARED_SECRET_ENV] ?? '').trim()
  if (keystring === '' && sharedSecret === '') return undefined
  if (keystring === '' || sharedSecret === '') throw new Error(`${ETSY_API_KEY_ENV} and ${ETSY_SHARED_SECRET_ENV} must be set together`)
  if (!KEY_FORMAT.test(keystring)) throw new Error(`${ETSY_API_KEY_ENV} must be 8 to 128 letters, digits, "-" or "_"`)
  if (!KEY_FORMAT.test(sharedSecret)) throw new Error(`${ETSY_SHARED_SECRET_ENV} must be 8 to 128 letters, digits, "-" or "_"`)
  return { keystring, sharedSecret }
}

/**
 * A fetch that can reach `https://api.etsy.com` and nothing else, and never follows a redirect: every call carries the app key and, for the API, the shop's
 * bearer token, so a redirect to another host would hand them over. The base URL of the adapter is never taken from the environment in production (docs/etsy-adapter.md).
 */
export function createEtsyFetch(inner: (input: string, init: RequestInit) => Promise<Response> = (input, init) => fetch(input, init)): FetchLike {
  return (input, init) => {
    let url: URL
    try {
      url = new URL(input)
    } catch {
      throw new Error('Etsy request refused: not a URL')
    }
    if (url.origin !== ETSY_API_ORIGIN) throw new Error('Etsy request refused: only https://api.etsy.com is reachable')
    return inner(input, { ...init, redirect: 'error' })
  }
}

/** The record of an applied write (`IdempotencyStore`). A row of another shape is treated as absent. */
const recordedSchema = z.strictObject({ fingerprint: z.string().min(1).max(200), listing: remoteListingSchema })
export const parseRecordedOutcome = (value: unknown): z.infer<typeof recordedSchema> | undefined => {
  const parsed = recordedSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** The record of a create that got as far as a remote id (`PendingCreateStore`). */
const pendingCreateSchema = z.strictObject({ fingerprint: z.string().min(1).max(200), id: z.string().regex(/^[0-9]{1,20}$/) })
export const parsePendingCreate = (value: unknown): z.infer<typeof pendingCreateSchema> | undefined => {
  const parsed = pendingCreateSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}
