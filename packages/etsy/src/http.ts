// The HTTP layer of the Etsy adapter (task E04). It talks through an INJECTED `fetch` (the worker passes the real one, tests pass the fake
// Etsy API), so no socket is opened here. Request rules come from Etsy's OpenAPI spec and the "requests" and "authentication" pages
// (docs/etsy-prerequisites.md): `x-api-key: <keystring>:<shared secret>` on every call, `Authorization: Bearer <access token>` for owner calls,
// form encoded bodies for create, update and properties, JSON only for the inventory PUT, multipart for images.
// FAILURES never carry provider text, tokens or URLs: every failure is an `AdapterError` (fixed code, redacted short message) thrown as an
// `EtsyFailure`, which each operation turns into a `Result`. A WRITE whose answer is lost (network error, abort, any 5xx but 503) is an UNKNOWN
// outcome (`timeout_after_write` / `internal`): the core reconciles instead of retrying.
import { adapterError, type AdapterError, type AdapterErrorCode } from '@marketplace/integrations'

export const ETSY_API_BASE = 'https://api.etsy.com/v3/application'
export const ETSY_TOKEN_URL = 'https://api.etsy.com/v3/public/oauth/token'
export const ETSY_CONNECT_URL = 'https://www.etsy.com/oauth/connect'

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>
export type EtsyAppKey = { readonly keystring: string; readonly sharedSecret: string }

/** An adapter error travelling up to the operation wrapper. Never leaves this package. */
export class EtsyFailure extends Error {
  readonly error: AdapterError
  constructor(error: AdapterError) {
    super(error.code)
    this.name = 'EtsyFailure'
    this.error = error
  }
}
export const fail = (code: AdapterErrorCode, details?: Parameters<typeof adapterError>[1]): never => {
  throw new EtsyFailure(adapterError(code, details))
}

type Scalar = string | number | boolean
export type FormValue = Scalar | readonly Scalar[] | null | undefined

export type Call = {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Path under `/v3/application` (starts with `/`). */
  readonly path: string
  readonly query?: Readonly<Record<string, FormValue>>
  readonly form?: Readonly<Record<string, FormValue>>
  readonly json?: unknown
  readonly multipart?: FormData
  /** Owner access token; absent: only the API key is sent. */
  readonly accessToken?: string
  /** The call changes remote state: a lost answer is an unknown outcome. */
  readonly write: boolean
  readonly signal?: AbortSignal | undefined
}

export type Answer = { readonly status: number; readonly body: unknown; readonly headers: Headers }

/** Etsy sends arrays as comma separated values in form bodies and queries (the listings tutorial's `image_ids`); other encodings are unverified. */
function encode(values: Readonly<Record<string, FormValue>>): URLSearchParams {
  const out = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null) continue
    out.set(key, Array.isArray(value) ? value.join(',') : String(value))
  }
  return out
}

const retryAfter = (headers: Headers): number => {
  const raw = Number(headers.get('retry-after'))
  return Number.isFinite(raw) && raw >= 1 ? Math.min(86_400, Math.ceil(raw)) : 60
}

/** Provider text only ever goes through `adapterError`, which redacts and bounds it. */
const providerText = (body: unknown): string | undefined => {
  if (typeof body === 'object' && body !== null && 'error' in body && typeof (body as { error: unknown }).error === 'string') return (body as { error: string }).error
  return undefined
}

/** HTTP status to the closed error vocabulary. Exported for the tests. */
export function errorForStatus(status: number, body: unknown, headers: Headers, write: boolean): AdapterError {
  const text = providerText(body)
  const message = text === undefined ? {} : { message: text }
  const providerCode = `http_${status}`
  if (status === 401) return adapterError('auth_expired', { providerCode, ...message })
  if (status === 403) {
    // Etsy gives only a text for 403. A missing scope or an unusable token is an authorisation problem (reconnect); anything else is a refusal of the request.
    if (text !== undefined && /scope|token|oauth|credential/i.test(text)) return adapterError('auth_expired', { providerCode, ...message })
    return adapterError('validation_rejected', { providerCode, ...message, issues: [{ path: 'listing', code: 'provider_forbidden', severity: 'error', message: text ?? 'Etsy refused the request.' }] })
  }
  if (status === 404) return adapterError('not_found', { providerCode, ...message })
  if (status === 409) return adapterError('conflict', { providerCode, ...message })
  if (status === 400 || status === 422) return adapterError('validation_rejected', { providerCode, ...message, issues: [{ path: 'listing', code: 'provider_rejected', severity: 'error', message: text ?? 'Etsy rejected the data.' }] })
  if (status === 429) return adapterError('rate_limited', { providerCode, ...message, retryAfterSeconds: retryAfter(headers) })
  if (status === 503) return adapterError('unavailable', { providerCode, ...message, retryAfterSeconds: retryAfter(headers) })
  // Any other failure: a read is simply unavailable; a write may have been applied before the failure.
  if (write) return adapterError('internal', { providerCode, ...message, outcomeUnknown: true })
  return adapterError('unavailable', { providerCode, ...message })
}

export type HttpDeps = {
  readonly fetch: FetchLike
  readonly key: EtsyAppKey
  readonly baseUrl?: string
  readonly timeoutMs?: number
}

export type Http = {
  /** Executes the call and returns the JSON body of a 2xx answer (null for 204). Throws `EtsyFailure`. */
  send(call: Call): Promise<unknown>
  /** The token endpoint (public, no API key). Throws `EtsyFailure` with auth semantics. */
  token(form: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<unknown>
}

export function createHttp(deps: HttpDeps): Http {
  const base = deps.baseUrl ?? ETSY_API_BASE
  const timeoutMs = deps.timeoutMs ?? 30_000
  const signalOf = (given?: AbortSignal) => (given === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([given, AbortSignal.timeout(timeoutMs)]))

  async function exchange(url: string, init: RequestInit, write: boolean): Promise<Answer> {
    let response: Response
    try {
      response = await deps.fetch(url, init)
    } catch {
      // No answer at all: nothing is known about a write. The error carries no text of the failure (it may hold a URL).
      if (write) return fail('timeout_after_write')
      return fail('unavailable', { message: 'Etsy could not be reached.', providerCode: 'network' })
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
      const url = new URL(base + call.path)
      if (call.query) for (const [k, v] of encode(call.query)) url.searchParams.set(k, v)
      const headers: Record<string, string> = { 'x-api-key': `${deps.key.keystring}:${deps.key.sharedSecret}`, accept: 'application/json' }
      if (call.accessToken !== undefined) headers.authorization = `Bearer ${call.accessToken}`
      const init: RequestInit = { method: call.method, headers, signal: signalOf(call.signal) }
      if (call.form !== undefined) {
        headers['content-type'] = 'application/x-www-form-urlencoded; charset=utf-8'
        init.body = encode(call.form).toString()
      } else if (call.json !== undefined) {
        headers['content-type'] = 'application/json; charset=utf-8'
        init.body = JSON.stringify(call.json)
      } else if (call.multipart !== undefined) {
        init.body = call.multipart // the runtime sets the multipart boundary
      }
      const answer = await exchange(url.toString(), init, call.write)
      if (answer.status >= 200 && answer.status < 300) return answer.body
      throw new EtsyFailure(errorForStatus(answer.status, answer.body, answer.headers, call.write))
    },
    async token(form, signal) {
      const init: RequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', accept: 'application/json' },
        body: encode(form).toString(),
        signal: signalOf(signal),
      }
      const answer = await exchange(ETSY_TOKEN_URL, init, false)
      if (answer.status >= 200 && answer.status < 300) return answer.body
      // 400 (invalid_grant, invalid_client, bad verifier) and 401 mean the grant or refresh token is no good; 429 and 5xx are the provider's state.
      if (answer.status === 400 || answer.status === 401 || answer.status === 403) return fail('auth_expired', { providerCode: `http_${answer.status}` })
      throw new EtsyFailure(errorForStatus(answer.status, answer.body, answer.headers, false))
    },
  }
}
