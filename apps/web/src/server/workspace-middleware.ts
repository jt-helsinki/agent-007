import { createMiddleware } from '@tanstack/react-start'
import { setResponseStatus } from '@tanstack/react-start/server'
import { getDb } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { INTERNAL_ERROR, toPublicError } from './public-errors'
import { resolveWorkspace } from './workspace'

/**
 * Every data server function lists `requireAuth` AND this middleware (`.middleware([requireAuth, requireWorkspace])`;
 * test/server-fn-guard.test.ts fails otherwise). It runs after requireAuth and exposes `context.workspace` (`{ id, name,
 * defaultCurrency, timezone }`) resolved from the signed-in user's membership. A workspace id from the client is never read.
 */
export const requireWorkspace = createMiddleware({ type: 'function' })
  .middleware([requireAuth])
  .server(async ({ next, context }) => {
    let workspace
    try {
      workspace = await resolveWorkspace(getDb(), context.user.id)
    } catch (error) {
      toPublicError('requireWorkspace', error)
      setResponseStatus(500)
      throw new Error(INTERNAL_ERROR)
    }
    return next({ context: { workspace } })
  })
