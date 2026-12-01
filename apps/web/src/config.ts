import { isIP } from 'node:net'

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

/**
 * Root of the private image storage (task I05, docs/storage.md): an ABSOLUTE directory on one filesystem that supports hard links
 * (`/data/storage` in Docker, the `app_storage` volume). Server-only, never logged. Required by the image upload and serve routes
 * only, so the rest of the app starts without it; a missing or relative value is refused when storage is first used.
 */
export function storageRoot(): string {
  const value = process.env.STORAGE_ROOT
  if (!value) throw new Error('STORAGE_ROOT is not set. Use an absolute directory outside the repository (Docker: /data/storage).')
  if (!value.startsWith('/') || value.includes('\0')) throw new Error('STORAGE_ROOT must be an absolute path.')
  return value
}

/**
 * Task C09 (decision #98): the largest video the WEB upload accepts, from the optional MEDIA_VIDEO_MAX_MB (whole megabytes, MiB, 1 to
 * 1024; default 200). The body is streamed to storage, never buffered, so the cap costs disk and time, not memory. Telegram's cap is
 * fixed (20 MB, the Bot API limit) and not configurable here. There is NO storage quota or free-space check (a follow-up): the cap bounds one upload, not the volume. An invalid value is refused loudly instead of silently using the default.
 */
export const DEFAULT_VIDEO_MAX_MB = 200
export function videoMaxBytes(): number {
  const raw = process.env.MEDIA_VIDEO_MAX_MB?.trim()
  if (!raw) return DEFAULT_VIDEO_MAX_MB * 1024 * 1024
  if (!/^\d{1,4}$/.test(raw) || Number(raw) < 1 || Number(raw) > 1024) throw new Error('MEDIA_VIDEO_MAX_MB must be a whole number of megabytes from 1 to 1024.')
  return Number(raw) * 1024 * 1024
}

/**
 * The raw credential key ring value (task M03, decision #114): MARKETPLACE_CREDENTIAL_KEYS, `id:base64` entries, the first one current. Server-only;
 * `Keyring.fromEnv` (@marketplace/db) parses it. Missing or malformed does not stop the app: the vault then FAILS CLOSED (accounts cannot be connected,
 * credentials cannot be read) with a fixed code. The value is never logged or echoed.
 */
export const credentialKeysRaw = (): string | undefined => process.env.MARKETPLACE_CREDENTIAL_KEYS
