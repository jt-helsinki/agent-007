import { isIP } from 'node:net'

/** Fails fast when required configuration is missing (implementation plan §3). */
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error('DATABASE_URL is not set. Copy apps/web/.env.example to apps/web/.env and run `pnpm db:up`.')
  }
  return url
}

/** Better Auth only warns about a missing or weak secret outside production, so the app enforces it everywhere. */
export function authSecret(): string {
  // Better Auth prefers BETTER_AUTH_SECRETS (plural, key rotation) over options.secret. Refuse it so the checked secret is the one used.
  if (process.env.BETTER_AUTH_SECRETS?.trim()) {
    throw new Error('BETTER_AUTH_SECRETS (plural) is set: it overrides the checked secret. Unset it and use BETTER_AUTH_SECRET.')
  }
  const secret = process.env.BETTER_AUTH_SECRET
  if (!secret) {
    throw new Error('BETTER_AUTH_SECRET is not set. Generate one with `openssl rand -base64 48` and put it in apps/web/.env.')
  }
  if (secret.includes('replace-with')) {
    throw new Error('BETTER_AUTH_SECRET is still a placeholder: generate one with `openssl rand -base64 48`.')
  }
  if (secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET is too short: use at least 32 characters (`openssl rand -base64 48`).')
  }
  return secret
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** The public origin of the app (scheme, host, port). It is also the only trusted origin for auth requests. */
export function authUrl(): string {
  const value = process.env.BETTER_AUTH_URL
  if (!value) {
    throw new Error('BETTER_AUTH_URL is not set. Use the public origin of the app, for example http://localhost:3000.')
  }
  let url: URL
  try {
    url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol')
  } catch {
    throw new Error('BETTER_AUTH_URL is not a valid http(s) URL, for example http://localhost:3000.')
  }
  if (process.env.NODE_ENV === 'production' && url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('BETTER_AUTH_URL must be https in production (http is allowed only for localhost, 127.0.0.1 and [::1]).')
  }
  return url.origin
}

/**
 * Optional TRUSTED_PROXY_CIDRS: comma-separated IPs or CIDR ranges of the reverse proxy (for example Caddy's network).
 * Empty by default: then only a single-value X-Forwarded-For is trusted. Invalid entries fail fast.
 */
export function trustedProxyCidrs(): string[] {
  const raw = process.env.TRUSTED_PROXY_CIDRS?.trim()
  if (!raw) return []
  return raw.split(',').map((entry) => {
    const value = entry.trim()
    const [address, prefix, ...rest] = value.split('/')
    const family = isIP(address ?? '')
    const max = family === 4 ? 32 : 128
    const prefixOk = prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= max)
    if (family === 0 || rest.length > 0 || !prefixOk) {
      throw new Error('TRUSTED_PROXY_CIDRS must be a comma-separated list of IP addresses or CIDR ranges, for example 172.18.0.0/16.')
    }
    return value
  })
}
