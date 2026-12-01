// Input schemas of the account management server functions (task M03). Imported by the server-function file, and so by the browser bundle: only zod
// and the PURE domain package may be imported here. No schema carries a workspace id, a credential reference, a token or a redirect URI (the redirect
// URI is built on the server from BETTER_AUTH_URL).
import { ACCOUNT_ENVIRONMENTS, ACCOUNT_LABEL_MAX } from '@marketplace/domain'
import { z } from 'zod'

const accountId = z.uuid()
const version = z.number().int().min(1).max(2_147_483_647)

export const beginAccountAuthInput = z.strictObject({
  providerKey: z.string().regex(/^[a-z][a-z0-9_]*$/).max(40),
  /** The owner's explicit choice; it must be one the provider's manifest lists. Never guessed. */
  environment: z.enum(ACCOUNT_ENVIRONMENTS),
  region: z.string().regex(/^[A-Za-z0-9_-]+$/).max(40).optional(),
  label: z.string().trim().min(1).max(ACCOUNT_LABEL_MAX).optional(),
  /** Set to reconnect an existing account (the same provider account and environment); omitted for a new connection. */
  reconnectAccountId: accountId.optional(),
})

export const accountIdInput = z.strictObject({ accountId })

export const setAccountEnabledInput = z.strictObject({ accountId, enabled: z.boolean(), expectedVersion: version })

/** Disconnecting does NOT end remote listings: the owner must say that they understand, and the answer is stored. */
export const disconnectAccountInput = z.strictObject({ accountId, expectedVersion: version, acknowledgeRemoteListingsRemain: z.literal(true) })
