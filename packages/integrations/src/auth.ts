// Auth contract (task M01): begin and complete authorisation, refresh, connection health. NO SECRET appears in any input-to-result
// path of this contract: tokens, client secrets, refresh tokens and code verifiers live in the credential vault the adapter is built
// with (M03); results carry a credential REFERENCE, scopes and expiry times only. The authorisation `code` and `codeVerifier` are
// short-lived inputs to `completeAuth` and are never echoed.
import { ACCOUNT_HEALTH } from '@marketplace/domain'
import { z } from 'zod'
import { credentialRefSchema, scopeNameSchema } from './account.ts'
import { isoTimestampSchema, machineCodeSchema, remoteIdSchema } from './common.ts'

/** The core issues `state` (an unguessable, single-use value bound to the session) and verifies it itself; the adapter only passes it along. */
export const beginAuthInputSchema = z.strictObject({
  redirectUri: z.url({ protocol: /^https?$/ }).max(2000),
  state: z.string().min(16).max(200).regex(/^[A-Za-z0-9_.~-]+$/),
  /** PKCE challenge (the public half); the verifier stays with the core. */
  codeChallenge: z.string().min(43).max(128).regex(/^[A-Za-z0-9_.~-]+$/).optional(),
  scopes: z.array(scopeNameSchema).max(50).optional(),
})
export type BeginAuthInput = z.infer<typeof beginAuthInputSchema>

export const authStartSchema = z.strictObject({
  authorizationUrl: z.url({ protocol: /^https?$/ }).max(4000),
  /** Echo of the state sent, so the core can assert the adapter used it. */
  state: z.string().min(16).max(200),
})
export type AuthStart = z.infer<typeof authStartSchema>

export const completeAuthInputSchema = z.strictObject({
  code: z.string().min(1).max(2000),
  state: z.string().min(16).max(200).regex(/^[A-Za-z0-9_.~-]+$/),
  redirectUri: z.url({ protocol: /^https?$/ }).max(2000),
  codeVerifier: z.string().min(43).max(128).regex(/^[A-Za-z0-9_.~-]+$/).optional(),
})
export type CompleteAuthInput = z.infer<typeof completeAuthInputSchema>

export const authGrantSchema = z.strictObject({
  /** Reference to the stored credentials (never the credentials). */
  credentialRef: credentialRefSchema,
  externalAccountId: remoteIdSchema,
  region: z.string().min(1).max(40).regex(/^[A-Za-z0-9_-]+$/).nullable(),
  grantedScopes: z.array(scopeNameSchema).max(100),
  accessExpiresAt: isoTimestampSchema.nullable(),
})
export type AuthGrant = z.infer<typeof authGrantSchema>

export const refreshAuthInputSchema = z.strictObject({})
export const authRefreshSchema = z.strictObject({
  credentialRef: credentialRefSchema,
  grantedScopes: z.array(scopeNameSchema).max(100),
  accessExpiresAt: isoTimestampSchema.nullable(),
})
export type AuthRefresh = z.infer<typeof authRefreshSchema>

export const checkHealthInputSchema = z.strictObject({})
/** `unknown` is the pre-check state of the account, never the answer of a check. */
export const HEALTH_CHECK_STATUSES = ACCOUNT_HEALTH.filter((s) => s !== 'unknown')
export const connectionHealthSchema = z.strictObject({
  status: z.enum(['healthy', 'degraded', 'failing', 'reauth_required']),
  checkedAt: isoTimestampSchema,
  accessExpiresAt: isoTimestampSchema.nullable(),
  /** Scopes the app needs and the grant lacks. */
  missingScopes: z.array(scopeNameSchema).max(100),
  /** Fixed machine code for the owner message ("scope_missing", "token_expired" ...). Never provider text. */
  reason: machineCodeSchema.nullable(),
})
export type ConnectionHealth = z.infer<typeof connectionHealthSchema>
