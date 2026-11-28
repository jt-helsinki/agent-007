import { betterAuth } from 'better-auth'
import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { tanstackStartCookies } from 'better-auth/tanstack-start'
import { authSecret, authUrl, trustedProxyCidrs } from './config'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './password-policy'
import { getDb, schema } from '@marketplace/db'

/**
 * Better Auth endpoints that are NOT served over HTTP (the router answers 404 "Not Found"). Only /sign-in/email,
 * /sign-out and /get-session stay; the route in src/routes/api/auth/$.ts also allowlists them, which covers the
 * parameterized paths (/callback/:id, /reset-password/:token) that cannot be listed here. The server-side API
 * (auth.api.*) is not affected. Verified against the better-auth 1.7.28 router.
 */
export const DISABLED_AUTH_PATHS = [
  '/sign-up/email',
  '/sign-in/social',
  '/reset-password',
  '/verify-password',
  '/verify-email',
  '/send-verification-email',
  '/change-email',
  '/change-password',
  '/update-session',
  '/update-user',
  '/delete-user',
  '/delete-user/callback',
  '/request-password-reset',
  '/list-sessions',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/link-social',
  '/list-accounts',
  '/unlink-account',
  '/refresh-token',
  '/get-access-token',
  '/account-info',
  '/ok',
  '/error',
]

/**
 * One configuration, two modes (decision #74: single owner, email + password, database sessions).
 * Better Auth's own defaults are weaker in development and tests (rate limiting and origin checks are
 * production-only), so everything security-relevant is set explicitly here and tested.
 */
export function createAuth(options: { allowSignUp: boolean; baseURL?: string }) {
  const baseURL = options.baseURL ?? authUrl()
  return betterAuth({
    baseURL,
    secret: authSecret(),
    trustedOrigins: [baseURL],
    database: drizzleAdapter(getDb(), { provider: 'pg', schema }),
    disabledPaths: DISABLED_AUTH_PATHS,
    telemetry: { enabled: false },
    advanced: {
      // Client IP for rate limiting: a single X-Forwarded-For value (Caddy overwrites it). With TRUSTED_PROXY_CIDRS a
      // multi-hop chain is walked right to left. A missing or multi-hop header without it shares ONE bucket per path.
      ipAddress: { trustedProxies: trustedProxyCidrs() },
      database: { generateId: 'uuid' },
      // Better Auth skips these under test by default; explicit false keeps the tests meaningful.
      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    // In memory, per process (no database storage for now: follow-up). A custom rule REPLACES the built-in 3 per 10 s
    // for that path (one counter per IP and path): 10 per 5 minutes is the stricter long-window cap.
    rateLimit: { enabled: true, customRules: { '/sign-in/email': { window: 300, max: 10 } } },
    emailAndPassword: {
      enabled: true,
      disableSignUp: !options.allowSignUp,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
    },
    // cookieCache stays off so a revoked session stops working immediately.
    plugins: [tanstackStartCookies()], // must be the last plugin
  })
}

/**
 * Mounted at /api/auth and used for every session check. Public sign-up is refused.
 * The sign-up-enabled variant, createAuth({ allowSignUp: true }), is built lazily by setupOwner (src/server/auth.fns.ts)
 * only after it saw that no owner exists. No module-level sign-up-enabled instance exists; a test enforces this.
 */
export const auth = createAuth({ allowSignUp: false })
