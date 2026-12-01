import { createServerFn } from '@tanstack/react-start'
import { CredentialVault, Keyring, getDb, type WorkspaceInfo } from '@marketplace/db'
import { createProviderCatalog, type ProviderCatalog } from '@marketplace/integrations/providers'
import { authUrl, credentialKeysRaw } from '../config'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as A from './accounts.core'
import { accountIdInput, beginAccountAuthInput, disconnectAccountInput, setAccountEnabledInput } from './account-schemas'
import { requireWorkspace } from './workspace-middleware'

// Marketplace account management (task M03). Contract: docs/ui-data-contract.md (*Marketplace accounts*). EVERY function lists requireAuth AND
// requireWorkspace (test/server-fn-guard.test.ts fails otherwise); the workspace is `context.workspace`, never input. Web calls a provider only for
// the OAuth start and callback (the mock providers in this build); health checks are queued for the worker. Nothing returns a secret or a credential reference.

let catalog: ProviderCatalog | undefined
/** The provider catalog of this process (built once; trusted code, never from the browser). */
const providerCatalog = (): ProviderCatalog => (catalog ??= createProviderCatalog())

/** Builds the dependencies from the environment on every call (cheap; the key ring is re-read so a corrected key needs no restart of the vault object). */
export function accountDeps(): A.AccountDeps {
  const db = getDb()
  const keyring = Keyring.fromEnv(credentialKeysRaw())
  return { db, keyring, vault: new CredentialVault(db, keyring), catalog: providerCatalog(), redirectUri: () => `${authUrl()}/api/oauth/callback` }
}

const ctxOf = (context: { user: { id: string; sessionId: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, sessionId: context.user.sessionId, workspace: context.workspace })

/** The provider catalog: what can be connected, its environments, regions and requested scopes (from the registered manifests). */
export const listMarketplaceProviders = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(() => mapErrors('listMarketplaceProviders', async () => A.listProvidersCore(accountDeps())))

/** Every account of the workspace (also disconnected ones) and whether the credential vault is usable. */
export const listMarketplaceAccounts = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(({ context }) => mapErrors('listMarketplaceAccounts', async () => A.listAccountsCore(accountDeps(), ctxOf(context))))

export const getMarketplaceAccount = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(accountIdInput)
  .handler(({ data, context }) => mapErrors('getMarketplaceAccount', async () => A.getAccountCore(accountDeps(), ctxOf(context), data.accountId)))

/** Starts connecting (or reconnecting) an account: answers with the authorisation URL only; the browser then goes to the provider and comes back to /api/oauth/callback. */
export const beginAccountAuth = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(beginAccountAuthInput)
  .handler(({ data, context }) => mapErrors('beginAccountAuth', async () => A.beginAccountAuthCore(accountDeps(), ctxOf(context), data)))

/** Version-checked enable or disable: `{ ok: false, code: 'version_conflict', latest }` or a refusal code instead of a write. */
export const setMarketplaceAccountEnabled = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(setAccountEnabledInput)
  .handler(({ data, context }) => mapErrors('setMarketplaceAccountEnabled', async () => A.setAccountEnabledCore(accountDeps(), ctxOf(context), data)))

/** Revokes the connection LOCALLY (credential deleted, writes disabled). Remote listings are not ended; `acknowledgeRemoteListingsRemain: true` is required and recorded. */
export const disconnectMarketplaceAccount = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(disconnectAccountInput)
  .handler(({ data, context }) => mapErrors('disconnectMarketplaceAccount', async () => A.disconnectAccountCore(accountDeps(), ctxOf(context), data)))

/** "Check now": queues a health check for the worker; the result shows on the account (`lastCheckedAt`, `health`) when it has run. */
export const checkAccountHealth = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(accountIdInput)
  .handler(({ data, context }) => mapErrors('checkAccountHealth', async () => A.checkAccountHealthCore(accountDeps(), ctxOf(context), data.accountId)))
