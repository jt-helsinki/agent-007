// Builds the Etsy provider for the worker (task E04a, decision #131), or nothing when the Etsy app key is not configured. Its calls can reach api.etsy.com only, photos come
// from the private store (derivative only), and the idempotency records live in the database so a restart does not lose them.
import { createProviderOutcomeStore, type Db } from '@marketplace/db'
import { createEtsyFetch, createEtsyProviderFactory, parsePendingCreate, parseRecordedOutcome, type EtsyAppKey } from '@marketplace/etsy'
import type { Storage } from '@marketplace/storage'
import { createStorageMediaReader } from './media-reader.ts'

type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export function buildEtsyProvider(deps: { db: Db; storage: Storage | null; key: EtsyAppKey | undefined; fetch?: FetchLike }) {
  if (!deps.key) return undefined
  return createEtsyProviderFactory({
    fetch: createEtsyFetch(deps.fetch),
    key: deps.key,
    media: createStorageMediaReader({ db: deps.db, storage: deps.storage }),
    stores: {
      idempotency: createProviderOutcomeStore(deps.db, 'outcome', parseRecordedOutcome),
      pendingCreates: createProviderOutcomeStore(deps.db, 'pending_create', parsePendingCreate),
    },
  })
}
