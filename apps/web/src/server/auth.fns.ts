import { createServerFn } from '@tanstack/react-start'
import { getRequestHeaders, setResponseStatus } from '@tanstack/react-start/server'
import { count } from 'drizzle-orm'
import { z } from 'zod'
import { createAuth } from '../auth'
import { getDb, schema } from '@marketplace/db'
import { MAX_PASSWORD_LENGTH, passwordProblem } from '../password-policy'
import { PublicError, toPublicError } from './public-errors'
import { getSessionUser } from './session-user'

// PUBLIC server functions (listed in the allowlist of test/server-fn-guard.test.ts). Keep this list minimal.
// Any unexpected error becomes HTTP 500 'internal_error' with no detail (toPublicError logs a redacted line).

async function ownerExists(): Promise<boolean> {
  const [row] = await getDb().select({ n: count() }).from(schema.user)
  return (row?.n ?? 0) > 0
}

async function mapErrors<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const mapped = toPublicError(label, error)
    if (!(mapped instanceof PublicError)) setResponseStatus(500)
    throw mapped
  }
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
      try {
        const result = await createAuth({ allowSignUp: true }).api.signUpEmail({ body: data })
        return { id: result.user.id }
      } catch (error) {
        // Lost a race against another setup (unique index): same neutral answer. Anything else is unexpected.
        if (await ownerExists()) {
          setResponseStatus(404)
          throw new PublicError('not_found')
        }
        throw error
      }
    }),
  )
