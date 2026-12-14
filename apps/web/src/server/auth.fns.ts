import { createServerFn } from '@tanstack/react-start'
import { getRequestHeaders } from '@tanstack/react-start/server'
import { mapErrors } from './fn-errors'
import { getSessionUser } from './session-user'

// PUBLIC server function (listed in the allowlist of test/server-fn-guard.test.ts). Keep this list minimal.
// Any unexpected error becomes HTTP 500 'internal_error' with no detail (toPublicError logs a redacted line).

/** Public: used by route guards only (UX). Returns the signed-in user or null. */
export const getSession = createServerFn({ method: 'GET' }).handler(() =>
  mapErrors('getSession', async () => {
    const user = await getSessionUser(getRequestHeaders())
    return user ? { user: { id: user.id, email: user.email } } : null
  }),
)
