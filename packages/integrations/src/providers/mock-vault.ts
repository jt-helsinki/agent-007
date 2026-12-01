// Gives the M02 mock adapter the behaviour a real adapter has with a vault (task M03): `auth.complete` and `auth.refresh` STORE the new
// credential under the reference they return, every other operation (health included) READS it first, and a missing, unreadable or unavailable
// credential is refused. The tokens are deterministic FAKE strings (this package has no randomness and the mock talks to nothing): the point
// is that the whole path (encrypt, store, read, rotate, delete) is the real one. A real adapter does the same through `AccountVault`.
import type { MarketplaceAdapter } from '../adapter.ts'
import type { AccountContext } from '../account.ts'
import { adapterError, err, ok, type Result } from '../errors.ts'
import type { AccountVault } from '../vault.ts'

const AUTH_ENTRY = new Set(['beginAuth', 'completeAuth'])

export function withMockVault(inner: MarketplaceAdapter, vault: AccountVault): MarketplaceAdapter {
  const source = inner as unknown as Record<string, unknown>
  const wrapped: Record<string, unknown> = { manifest: inner.manifest }
  const storeFor = async (ref: string, scopes: readonly string[], accessExpiresAt: string | null): Promise<Result<never> | null> => {
    const written = await vault.write(ref, { accessToken: `mock-access:${ref}`, refreshToken: `mock-refresh:${ref}`, accessExpiresAt, scopes })
    return written.ok ? null : err('unavailable', { message: 'The credential could not be stored.', providerCode: written.code })
  }
  for (const [name, fn] of Object.entries(source)) {
    if (typeof fn !== 'function') continue
    const call = (ctx: AccountContext, input: unknown) => (fn as (c: AccountContext, i: unknown) => Promise<Result<unknown>>).call(inner, ctx, input)
    if (name === 'completeAuth') {
      wrapped[name] = async (ctx: AccountContext, input: unknown) => {
        const result = await call(ctx, input)
        if (!result.ok) return result
        const grant = result.value as { credentialRef: string; grantedScopes: string[]; accessExpiresAt: string | null }
        // A real adapter issues a NEW reference per grant. The mock's is deterministic per provider account, so a re-grant (reconnect) gets a numbered one.
        const fresh = await uniqueRef(vault, grant.credentialRef)
        if (fresh === null) return err('unavailable', { message: 'The credential could not be stored.', providerCode: 'credential_invalid' })
        return (await storeFor(fresh, grant.grantedScopes, grant.accessExpiresAt)) ?? ok({ ...grant, credentialRef: fresh })
      }
    } else if (name === 'refreshAuth') {
      wrapped[name] = async (ctx: AccountContext, input: unknown) => {
        const current = ctx.scope.credentialRef === null ? null : await vault.read(ctx.scope.credentialRef)
        if (current === null || !current.ok) return unreadable(current)
        // A provider that rotates refresh tokens: the old credential is only useful for this exchange.
        if (current.secrets.refreshToken === null) return err('auth_expired')
        const result = await call(ctx, input)
        if (!result.ok) return result
        const next = result.value as { credentialRef: string; grantedScopes: string[]; accessExpiresAt: string | null }
        return (await storeFor(next.credentialRef, next.grantedScopes, next.accessExpiresAt)) ?? result
      }
    } else if (AUTH_ENTRY.has(name) || name === 'manifest') {
      wrapped[name] = fn.bind(inner)
    } else {
      wrapped[name] = async (ctx: AccountContext, input: unknown) => {
        const current = ctx.scope.credentialRef === null ? null : await vault.read(ctx.scope.credentialRef)
        if (current === null || !current.ok) {
          // Health reports what is wrong; every other operation is refused until the credential is back.
          if (name === 'checkHealth' && (current === null || current.code === 'credential_not_found')) {
            return ok({ status: 'reauth_required', checkedAt: (ctx.now?.() ?? new Date(0)).toISOString(), accessExpiresAt: null, missingScopes: [], reason: 'credential_missing' })
          }
          return unreadable(current)
        }
        return call(ctx, input)
      }
    }
  }
  return wrapped as unknown as MarketplaceAdapter
}

/**
 * Missing credential: the token cannot be used (`auth_expired`: refresh or reconnect). An UNREADABLE blob (`credential_unreadable`: wrong or garbled key,
 * tampering) and a missing key or vault are OPERATOR problems, not the provider rejecting the token: `unavailable` (retryable, never a reauth verdict), so a
 * bad key cannot mark every account `reauth_required`. A real adapter must map vault codes the same way (docs/credential-vault.md, *Adapter rule*).
 */
function unreadable(read: Awaited<ReturnType<AccountVault['read']>> | null): Result<never> {
  const code = read === null ? 'credential_not_found' : read.ok ? 'credential_unreadable' : read.code
  if (code === 'credential_not_found' || code === 'credential_invalid') return err('auth_expired', { providerCode: code })
  return err('unavailable', { message: 'The credential vault is unavailable.', providerCode: code })
}

/** `ref` when nothing is stored under it, else `ref.1`, `ref.2`, ... (a vault that fails for another reason: null). */
async function uniqueRef(vault: AccountVault, ref: string): Promise<string | null> {
  for (let n = 0; n < 50; n += 1) {
    const candidate = n === 0 ? ref : `${ref}.${n}`
    const read = await vault.read(candidate)
    if (!read.ok && read.code === 'credential_not_found') return candidate
    if (!read.ok && read.code !== 'credential_unreadable' && read.code !== 'credential_invalid') return null
  }
  return null
}
