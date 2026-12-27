// Builds the eBay provider for the worker (task E02), or nothing when no eBay keyset is configured. Its calls can reach the eBay API hosts only, photos come from
// the private store (derivative only: the same reader the Etsy provider uses), and the idempotency records live in the database so a restart does not lose them.
import { createProviderOutcomeStore, type Db } from '@marketplace/db'
import { createEbayFetch, createEbayProviderFactory, parsePendingCreate, parseRecordedOutcome, type EbayKeysets } from '@marketplace/ebay'
import type { Storage } from '@marketplace/storage'
import { createStorageMediaReader } from '../etsy/media-reader.ts' // shortcut: the reader is provider neutral (account scoped web-1600 derivative); move it out of etsy/ when a third provider needs it

type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export function buildEbayProvider(deps: { db: Db; storage: Storage | null; keysets: EbayKeysets | undefined; fetch?: FetchLike }) {
  if (!deps.keysets) return undefined
  return createEbayProviderFactory({
    fetch: createEbayFetch(deps.fetch),
    keysets: deps.keysets,
    media: createStorageMediaReader({ db: deps.db, storage: deps.storage }),
    stores: {
      idempotency: createProviderOutcomeStore(deps.db, 'outcome', parseRecordedOutcome),
      pendingCreates: createProviderOutcomeStore(deps.db, 'pending_create', parsePendingCreate),
    },
  })
}
