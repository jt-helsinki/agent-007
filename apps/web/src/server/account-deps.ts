import { CredentialVault, Keyring, getDb } from '@marketplace/db'
import { createEbayFetch, createEbayProviderFactory, ebayKeysetsFromEnv } from '@marketplace/ebay'
import { createEtsyFetch, createEtsyProviderFactory, etsyAppKeyFromEnv } from '@marketplace/etsy'
import { createProviderCatalog, type ProviderCatalog } from '@marketplace/integrations/providers'
import { appUrl, credentialKeysRaw } from '../config'
import type * as A from './accounts.core'

// Server-only dependencies of the account functions. They live OUTSIDE accounts.ts on purpose: Start strips the code inside server-function handlers from the browser
// bundle, but an exported helper at the top of a server-function module stays, and with it the database driver (which needs Node's Buffer and broke /settings,
// /reports and /sales in the browser, task H14). Only handlers, the OAuth callback route and tests import this file.

let catalog: ProviderCatalog | undefined
/**
 * Etsy (task E04a) is offered only when ETSY_API_KEY and ETSY_SHARED_SECRET are both set (the worker needs the same pair). The web only runs the connect flow
 * (`auth.begin`, `auth.complete`), so it gets the Etsy-only fetch but no photo source and no persistent records (listing commands run in the worker). A malformed
 * value hides Etsy and logs the variable name once, never the value, rather than taking every account screen down; the worker refuses to start on it.
 */
function etsyProvider() {
  try {
    const key = etsyAppKeyFromEnv(process.env)
    if (!key) return undefined
    return createEtsyProviderFactory({ fetch: createEtsyFetch(), key, media: { read: async () => ({ ok: false, code: 'unavailable' }) } })
  } catch (error) {
    console.error(`web: Etsy is not offered: ${error instanceof Error ? error.message : 'the Etsy app key is malformed'}`)
    return undefined
  }
}
/** eBay (task E02): the same arrangement as Etsy: offered only with a keyset, the eBay-only fetch, no photo source, no records; a malformed set hides eBay and logs the variable names once. */
function ebayProvider() {
  try {
    const keysets = ebayKeysetsFromEnv(process.env)
    if (!keysets) return undefined
    return createEbayProviderFactory({ fetch: createEbayFetch(), keysets, media: { read: async () => ({ ok: false, code: 'unavailable' }) } })
  } catch (error) {
    console.error(`web: eBay is not offered: ${error instanceof Error ? error.message : 'the eBay app keyset is malformed'}`)
    return undefined
  }
}
/** The provider catalog of this process (built once; trusted code, never from the browser). */
const providerCatalog = (): ProviderCatalog => {
  if (!catalog) {
    catalog = createProviderCatalog({ extra: [etsyProvider(), ebayProvider()].filter((p) => p !== undefined) })
  }
  return catalog
}

/** Builds the dependencies from the environment on every call (cheap; the key ring is re-read so a corrected key needs no restart of the vault object). */
export function accountDeps(): A.AccountDeps {
  const db = getDb()
  const keyring = Keyring.fromEnv(credentialKeysRaw())
  return { db, keyring, vault: new CredentialVault(db, keyring), catalog: providerCatalog(), redirectUri: () => `${appUrl()}/api/oauth/callback` }
}
