import { getDb } from '@marketplace/db'
import { authUrl } from '../config'
import { toPublicError } from './public-errors'
import type { Ctx } from './ctx'
import { getSessionUser } from './session-user'
import { resolveWorkspace } from './workspace'

// Raw HTTP routes (src/routes/api.*) do not pass through server-function middleware, so they authenticate here. The guard test lists
// the route files that may declare `server:` handlers and requires every one except the auth and health routes to call
// `routeContext`.

const json = (status: number, error: string) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } })

/**
 * For routes that change data: a request with a cookie must come from this app's own origin (BETTER_AUTH_URL), like the CSRF checks
 * of Better Auth and of Start's server functions. A missing, `null` or foreign Origin is refused with 403.
 */
export function sameOriginOrRefuse(request: Request): Response | null {
  return request.headers.get('origin') === authUrl() ? null : json(403, 'forbidden_origin')
}

/**
 * Session + workspace for a raw route: 401 `unauthenticated` without a valid session, otherwise `{ userId, workspace }` resolved
 * from the user's membership. `mutating` adds the same-origin check (first, so a forged cross-site request learns nothing).
 */
export async function routeContext(request: Request, options: { mutating: boolean }): Promise<{ ctx: Ctx } | { response: Response }> {
  try {
    // Inside the try: a missing or invalid BETTER_AUTH_URL (authUrl() throws) becomes a redacted 500, not an unhandled error.
    if (options.mutating) {
      const refused = sameOriginOrRefuse(request)
      if (refused) return { response: refused }
    }
    const user = await getSessionUser(request.headers)
    if (!user) return { response: json(401, 'unauthenticated') }
    return { ctx: { userId: user.id, workspace: await resolveWorkspace(getDb(), user.id) } }
  } catch (error) {
    toPublicError('routeContext', error)
    return { response: json(500, 'internal_error') }
  }
}

export { json as jsonError }
