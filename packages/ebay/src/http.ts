// The HTTP layer of the eBay adapter (task E02). It talks through an INJECTED `fetch` (the worker passes a guarded real one, tests pass the fake eBay
// API), so no socket is opened here. Request rules come from the official OpenAPI contracts (docs/ebay-adapter.md names each): `Authorization: Bearer` on
// every API call, JSON bodies, `Content-Language` on the writes that require it, multipart for the Media API. The token endpoint takes the keyset in a
// Basic header. FAILURES never carry provider text, tokens or URLs: every failure is an `AdapterError` (fixed code, redacted short message) thrown as an
// `EbayFailure`, which each operation turns into a `Result`. A WRITE whose answer is lost (network error, abort, any 5xx but 503) is an UNKNOWN outcome.
import { adapterError, type AdapterError, type AdapterErrorCode, type ValidationIssue } from '@marketplace/integrations'

export type EbayEnvironment = 'sandbox' | 'production'
/** Production hosts are in the contracts' `servers` ([D]); the sandbox hosts are NOT in them ([U], docs/ebay-adapter.md). Every API used lives on `api.*`. */
export const EBAY_API_HOSTS: Readonly<Record<EbayEnvironment, string>> = { production: 'https://api.ebay.com', sandbox: 'https://api.sandbox.ebay.com' }
/** The Identity API lives on its own host ([D] its contract's `servers`: apiz.ebay.com); the sandbox host is [U]. */
export const EBAY_IDENTITY_HOSTS: Readonly<Record<EbayEnvironment, string>> = { production: 'https://apiz.ebay.com', sandbox: 'https://apiz.sandbox.ebay.com' }
/** The consent page the owner's browser opens: [D] `authorizationUrl` of the contracts for production, [U] for the sandbox. Never fetched by the adapter. */
export const EBAY_CONSENT_URLS: Readonly<Record<EbayEnvironment, string>> = { production: 'https://auth.ebay.com/oauth2/authorize', sandbox: 'https://auth.sandbox.ebay.com/oauth2/authorize' }
/** [D] `tokenUrl` of the contracts (production host). */
export const EBAY_TOKEN_PATH = '/identity/v1/oauth2/token'

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>
export type EbayKeyset = { readonly clientId: string; readonly clientSecret: string; readonly ruName: string }

/** An adapter error travelling up to the operation wrapper. Never leaves this package. */
export class EbayFailure extends Error {
  readonly error: AdapterError
  constructor(error: AdapterError) {
    super(error.code)
    this.name = 'EbayFailure'
    this.error = error
  }
}
export const fail = (code: AdapterErrorCode, details?: Parameters<typeof adapterError>[1]): never => {
  throw new EbayFailure(adapterError(code, details))
}

export type Call = {
  readonly environment: EbayEnvironment
  readonly method: 'GET' | 'POST' | 'PUT'
  /** Host family: the Identity API is on another host than the others. */
  readonly api?: 'identity'
  /** Full path starting with the API prefix, e.g. `/sell/inventory/v1/offer`. */
  readonly path: string
  readonly query?: Readonly<Record<string, string | number | undefined>>
  readonly json?: unknown
  readonly multipart?: FormData
  readonly accessToken: string
  /** `Content-Language` header (required by the contracts on createOrReplaceInventoryItem, createOffer and updateOffer). */
  readonly contentLanguage?: string
  /** The call changes remote state: a lost answer is an unknown outcome. */
  readonly write: boolean
  readonly signal?: AbortSignal | undefined
}

type Answer = { readonly status: number; readonly body: unknown; readonly headers: Headers }

/** `Retry-After` is seconds or an HTTP date ([U] which one eBay sends); anything else is a minute. */
const retryAfter = (headers: Headers): number => {
  const text = headers.get('retry-after') ?? ''
  const raw = /^\d{1,9}$/.test(text.trim()) ? Number(text) : Math.ceil((Date.parse(text) - Date.now()) / 1000)
  return Number.isFinite(raw) && raw >= 1 ? Math.min(86_400, Math.ceil(raw)) : 60
}

/** eBay's error body is `{ errors: [{ errorId, ... }] }` ([D] `Error` schema). ONLY the numeric id is read: eBay's own text can carry a title, SKU or address, so it is never copied. */
function errorIds(body: unknown): (number | null)[] {
  const list = typeof body === 'object' && body !== null && Array.isArray((body as { errors?: unknown }).errors) ? ((body as { errors: unknown[] }).errors) : []
  return list.slice(0, 10).map((e) => {
    const id = typeof e === 'object' && e !== null ? (e as { errorId?: unknown }).errorId : undefined
    return typeof id === 'number' && Number.isInteger(id) && id >= 0 && id <= 99_999_999 ? id : null
  })
}

/** A 400 that really says "this object is not there" ([D] error tables of the contracts: 25702, 25701, 25713, 25710; fulfillment 32100; taxonomy 62005). */
export const NOT_FOUND_IDS: ReadonlySet<number> = new Set([25701, 25702, 25710, 25713, 32100, 62005, 62006])

/** HTTP status to the closed error vocabulary. Messages are fixed per code. Exported for the tests. */
export function errorForStatus(status: number, body: unknown, headers: Headers, write: boolean): AdapterError {
  const ids = errorIds(body)
  const first = ids[0] ?? null
  const providerCode = `http_${status}`
  if (status === 401 || status === 403) return adapterError('auth_expired', { providerCode, message: 'eBay refused the credentials or the scope.' })
  if (status === 404) return adapterError('not_found', { providerCode, message: 'eBay has no such object.' })
  if (status === 409) return adapterError('conflict', { providerCode, message: 'eBay reported a conflict.' })
  if (status === 429) return adapterError('rate_limited', { providerCode, message: 'eBay rate limit reached.', retryAfterSeconds: retryAfter(headers) })
  if (status === 503) return adapterError('unavailable', { providerCode, message: 'eBay is unavailable.', retryAfterSeconds: retryAfter(headers) })
  if (status === 400 || status === 422) {
    if (first !== null && NOT_FOUND_IDS.has(first)) return adapterError('not_found', { providerCode, message: 'eBay has no such object.' })
    const issues: ValidationIssue[] = (ids.length > 0 ? ids : [null]).map((id) => ({
      path: 'listing',
      code: id === null ? 'provider_rejected' : `ebay_${id}`,
      severity: 'error' as const,
      message: 'eBay rejected the data.',
    }))
    return adapterError('validation_rejected', { providerCode, message: 'eBay rejected the data.', issues })
  }
  // Any other failure: a read is simply unavailable; a write may have been applied before the failure.
  if (write) return adapterError('internal', { providerCode, message: 'eBay failed while writing.', outcomeUnknown: true })
  return adapterError('unavailable', { providerCode, message: 'eBay failed.' })
}

export type HttpDeps = { readonly fetch: FetchLike; readonly timeoutMs?: number }

export type Http = {
  /** Executes the call and returns the JSON body of a 2xx answer (null for 204 and for an empty body). Throws `EbayFailure`. */
  send(call: Call): Promise<unknown>
  /** The token endpoint, authenticated with the keyset (Basic). Throws `EbayFailure` with auth semantics. */
  token(environment: EbayEnvironment, keyset: EbayKeyset, form: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<unknown>
}

export function createHttp(deps: HttpDeps): Http {
  const timeoutMs = deps.timeoutMs ?? 30_000
  const signalOf = (given?: AbortSignal) => (given === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([given, AbortSignal.timeout(timeoutMs)]))

  async function exchange(url: string, init: RequestInit, write: boolean): Promise<Answer> {
    let response: Response
    try {
      response = await deps.fetch(url, init)
    } catch {
      // No answer at all: nothing is known about a write. The error carries no text of the failure (it may hold a URL).
      if (write) return fail('timeout_after_write')
      return fail('unavailable', { message: 'eBay could not be reached.', providerCode: 'network' })
    }
    let body: unknown = null
    if (response.status !== 204) {
      const text = await response.text().catch(() => '')
      if (text.length > 0) {
        try {
          body = JSON.parse(text)
        } catch {
          body = null
        }
      }
    }
    return { status: response.status, body, headers: response.headers }
  }

  return {
    async send(call) {
      const url = new URL((call.api === 'identity' ? EBAY_IDENTITY_HOSTS : EBAY_API_HOSTS)[call.environment] + call.path)
      for (const [k, v] of Object.entries(call.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v))
      const headers: Record<string, string> = { authorization: `Bearer ${call.accessToken}`, accept: 'application/json' }
      if (call.contentLanguage !== undefined) headers['content-language'] = call.contentLanguage
      const init: RequestInit = { method: call.method, headers, signal: signalOf(call.signal) }
      if (call.json !== undefined) {
        headers['content-type'] = 'application/json'
        init.body = JSON.stringify(call.json)
      } else if (call.multipart !== undefined) {
        init.body = call.multipart // the runtime sets the multipart boundary
      }
      const answer = await exchange(url.toString(), init, call.write)
      if (answer.status >= 200 && answer.status < 300) return answer.body
      throw new EbayFailure(errorForStatus(answer.status, answer.body, answer.headers, call.write))
    },
    async token(environment, keyset, form, signal) {
      const init: RequestInit = {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          // The client secret travels ONLY here, in the Basic header of the token request.
          authorization: `Basic ${btoa(`${keyset.clientId}:${keyset.clientSecret}`)}`,
        },
        body: new URLSearchParams(form).toString(),
        signal: signalOf(signal),
      }
      const answer = await exchange(EBAY_API_HOSTS[environment] + EBAY_TOKEN_PATH, init, false)
      if (answer.status >= 200 && answer.status < 300) return answer.body
      // 400 (invalid_grant, invalid_scope) and 401 (invalid_client) mean the grant, the refresh token or the keyset is no good; 429 and 5xx are the provider's state.
      if (answer.status === 400 || answer.status === 401 || answer.status === 403) return fail('auth_expired', { providerCode: `http_${answer.status}` })
      throw new EbayFailure(errorForStatus(answer.status, answer.body, answer.headers, false))
    },
  }
}
