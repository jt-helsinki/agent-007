// Account scope (task M01). Which provider account an operation runs against. It carries a credential REFERENCE only: the adapter
// resolves the reference to secrets through a vault it is constructed with (M03), so no secret is ever an argument, a result, an
// error or a log field of this contract.
import { ACCOUNT_ENVIRONMENTS } from '@marketplace/domain'
import { z } from 'zod'
import { providerKeySchema, remoteIdSchema } from './common.ts'

export const ACCOUNT_ENVIRONMENT_VALUES = ACCOUNT_ENVIRONMENTS
export type AccountEnvironment = (typeof ACCOUNT_ENVIRONMENTS)[number]

/** Opaque reference into the credential store (`marketplace_accounts.credential_ref`). Rejects anything that is not reference-shaped. */
export const credentialRefSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/, 'a reference, not a secret')

export const scopeNameSchema = z.string().min(1).max(300).regex(/^[\x21-\x7e]+$/, 'printable ASCII without spaces')

export const accountScopeSchema = z.strictObject({
  providerKey: providerKeySchema,
  externalAccountId: remoteIdSchema,
  /** Site, marketplace or region code, when the provider has several (null: none). */
  region: z.string().min(1).max(40).regex(/^[A-Za-z0-9_-]+$/).nullable(),
  environment: z.enum(ACCOUNT_ENVIRONMENTS),
  credentialRef: credentialRefSchema.nullable(),
  /** Scopes the owner granted (provider vocabulary). */
  grantedScopes: z.array(scopeNameSchema).max(100),
})
export type AccountScope = z.infer<typeof accountScopeSchema>

/** Per-call context. `accountId` is the local `marketplace_accounts.id`; `now` is injected so adapters stay deterministic in tests. */
export const accountContextSchema = z.strictObject({
  accountId: z.uuid(),
  scope: accountScopeSchema,
  /** Correlation id of the job or request, for logs. */
  requestId: z.string().min(1).max(100).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
})
export type AccountContext = z.infer<typeof accountContextSchema> & {
  /** Cancels the call (not serialisable, therefore not part of the schema). */
  readonly signal?: AbortSignal
  /** Clock for the adapter; defaults to the system clock when absent. */
  readonly now?: () => Date
}
