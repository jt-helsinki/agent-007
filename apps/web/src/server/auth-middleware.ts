import { createMiddleware } from '@tanstack/react-start'
import { getRequestHeaders, setResponseStatus } from '@tanstack/react-start/server'
import { getSessionUser } from './session-user'

/** Stable error code of the 401 reply. The client only sees the thrown message, so it must carry no detail. */
export const UNAUTHENTICATED = 'unauthenticated'

/**
 * Every server function except the explicitly public ones lists this middleware (`.middleware([requireAuth])`).
 * It loads the session from the database (no cookie cache), answers HTTP 401 without one, and exposes the
 * owner as `context.user` ({ id, email, sessionId }). Ownership checks (task I01) must use `context.user.id`,
 * never an id from the input. The logic lives in getSessionUser (unit-tested).
 */
export const requireAuth = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  const user = await getSessionUser(getRequestHeaders())
  if (!user) {
    setResponseStatus(401)
    throw new Error(UNAUTHENTICATED)
  }
  return next({ context: { user } })
})
