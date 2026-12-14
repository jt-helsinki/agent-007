import { createServerFn } from '@tanstack/react-start'
import { getRequestHeaders, setResponseStatus } from '@tanstack/react-start/server'
import { z } from 'zod'
import { createAuth } from '../auth'
import { getDb } from '@marketplace/db'
import { MAX_PASSWORD_LENGTH, passwordProblem } from '../password-policy'
import { mapErrors } from './fn-errors'
import { PublicError } from './public-errors'
import { getSessionUser } from './session-user'
import { ensureWorkspaceAfterSetup } from './workspace'

// PUBLIC server functions (listed in the allowlist of test/server-fn-guard.test.ts). Keep this list minimal.
// Any unexpected error becomes HTTP 500 'internal_error' with no detail (toPublicError logs a redacted line).

/**
 * Since Clerk (task H12, decision #158) nobody signs up through Better Auth: the first-run window is CLOSED for good, so `/setup` answers 404 and `getSetupState`
 * says no setup is needed. (The database no longer limits the number of users, so this is also what keeps `setupOwner` from creating one.) Task H13 deletes this flow.
 */
export async function ownerExists(): Promise<boolean> {
  return true
}

/** Public: tells /setup and the route guards whether the first-run window is still open. */
export const getSetupState = createServerFn({ method: 'GET' }).handler(() =>
  mapErrors('getSetupState', async () => ({ needsSetup: !(await ownerExists()) })),
)

/** Public: used by route guards only (UX). Returns the signed-in user or null. */
export const getSession = createServerFn({ method: 'GET' }).handler(() =>
  mapErrors('getSession', async () => {
    const user = await getSessionUser(getRequestHeaders())
    return user ? { user: { id: user.id, email: user.email } } : null
  }),
)

const setupInput = z
  .object({
    email: z.email().max(254),
    name: z.string().trim().min(1).max(100),
    password: z.string().max(MAX_PASSWORD_LENGTH),
  })
  .superRefine((value, ctx) => {
    const problem = passwordProblem(value.password, value.email)
    if (problem) ctx.addIssue({ code: 'custom', path: ['password'], message: `password_${problem}` })
  })

/**
 * Public, but works only while no owner exists (decision #75). After that it answers 404 with a neutral
 * message. The database also enforces one owner (unique index user_single_owner), so a concurrent second
 * call fails too. Signing up also signs the owner in (session cookie). The sign-up-enabled Better Auth
 * instance is built here, only after ownerExists() returned false.
 */
export const setupOwner = createServerFn({ method: 'POST' })
  .validator(setupInput)
  .handler(({ data }) =>
    mapErrors('setupOwner', async () => {
      if (await ownerExists()) {
        setResponseStatus(404)
        throw new PublicError('not_found')
      }
      let created: { id: string }
      try {
        const result = await createAuth({ allowSignUp: true }).api.signUpEmail({ body: data })
        created = { id: result.user.id }
      } catch (error) {
        // Lost a race against another setup (unique index): same neutral answer. Anything else is unexpected.
        if (await ownerExists()) {
          setResponseStatus(404)
          throw new PublicError('not_found')
        }
        throw error
      }
      // The owner's workspace and membership (task I05). A failure is logged (redacted) and does not fail setup: `requireWorkspace` repairs it.
      await ensureWorkspaceAfterSetup(getDb(), created.id)
      return created
    }),
  )
