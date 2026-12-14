import { CredentialVault, Keyring, getDb } from '@marketplace/db'
import { createProviderCatalog, type ProviderCatalog } from '@marketplace/integrations/providers'
import { appUrl, credentialKeysRaw } from '../config'
import type * as A from './accounts.core'

// Server-only dependencies of the account functions. They live OUTSIDE accounts.ts on purpose: Start strips the code inside server-function handlers from the browser
// bundle, but an exported helper at the top of a server-function module stays, and with it the database driver (which needs Node's Buffer and broke /settings,
// /reports and /sales in the browser, task H14). Only handlers, the OAuth callback route and tests import this file.

let catalog: ProviderCatalog | undefined
/** The provider catalog of this process (built once; trusted code, never from the browser). */
const providerCatalog = (): ProviderCatalog => (catalog ??= createProviderCatalog())

/** Builds the dependencies from the environment on every call (cheap; the key ring is re-read so a corrected key needs no restart of the vault object). */
export function accountDeps(): A.AccountDeps {
  const db = getDb()
  const keyring = Keyring.fromEnv(credentialKeysRaw())
  return { db, keyring, vault: new CredentialVault(db, keyring), catalog: providerCatalog(), redirectUri: () => `${appUrl()}/api/oauth/callback` }
}
