// What the account tasks and the adapter resolver need besides the database (task M03): the credential vault, the provider catalog and a clock.
// Built once by the process (worker.ts) and given to every handler through `WorkerServices.accounts`; tests substitute their own.
import type { CredentialVault, Db } from '@marketplace/db'
import type { ProviderCatalog } from '@marketplace/integrations/providers'

/** The services (no database: handlers get that from the task context, the process from its pool). */
export type AccountServices = {
  vault: CredentialVault
  catalog: ProviderCatalog
  now?: () => Date
  /** One line per call, already free of secrets (class and code only). Defaults to console.error. */
  log?: (line: string) => void
}
export type AccountRuntime = AccountServices & { db: Db }

export const nowOf = (rt: Pick<AccountRuntime, 'now'>): Date => (rt.now ?? (() => new Date()))()
