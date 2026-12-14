import { createFileRoute } from '@tanstack/react-router'
import { authUrl } from '../config'
import { accountDeps } from '../server/accounts'
import { completeOAuthCallbackCore } from '../server/accounts.core'
import { toPublicError } from '../server/public-errors'
import { isTopLevelNavigation, jsonError, routeContext } from '../server/route-auth'

// GET /api/oauth/callback?code=...&state=... : where a marketplace sends the browser back after the owner approved (or denied) the connection.
// This is a cross-site top-level navigation, so a same-origin (Origin header) check cannot apply; the protections are: a valid SESSION (the cookie is
// sent on a top-level GET), the STATE (unguessable, bound to workspace + user + session + provider, single use, 10 minutes, constant-time hash compare),
// PKCE, a redirect URI built from BETTER_AUTH_URL and never from this request, and Fetch Metadata (only a document navigation is answered).
// The answer is ALWAYS a 302 back into the app with a fixed code, so the code and state in this URL leave the address bar and the history entry's
// referrer: `/settings?accounts=connected&account=<id>` or `/settings?accounts=<fixed error code>`. Nothing from the request is echoed. Never logged.
const back = (origin: string, params: Record<string, string>): Response => {
  const target = new URL('/settings', origin)
  for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v)
  return new Response(null, { status: 302, headers: { Location: target.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } })
}

async function get(request: Request): Promise<Response> {
  let origin: string
  try {
    origin = authUrl()
  } catch (error) {
    toPublicError('oauthCallback', error)
    return jsonError(500, 'internal_error')
  }
  if (!isTopLevelNavigation(request.headers)) return jsonError(400, 'invalid_request')
  const auth = await routeContext(request, { mutating: false })
  if ('response' in auth) return auth.response.status === 401 ? Response.redirect(new URL('/sign-in', origin).toString(), 302) : auth.response
  try {
    const url = new URL(request.url)
    const result = await completeOAuthCallbackCore(accountDeps(), auth.ctx, { code: url.searchParams.get('code'), state: url.searchParams.get('state'), error: url.searchParams.get('error') })
    return result.ok ? back(origin, { accounts: 'connected', account: result.accountId }) : back(origin, { accounts: result.code })
  } catch (error) {
    toPublicError('oauthCallback', error)
    return back(origin, { accounts: 'internal_error' })
  }
}

export const Route = createFileRoute('/api/oauth/callback')({
  server: { handlers: { GET: ({ request }) => get(request) } },
})
