// Task E04a: the web offers Etsy only when the registered app's key is configured, and a bad value never takes the account screens down or leaks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const KEY = 'AbCd1234EfGh5678IjKl9012'
const SECRET = 'sEcReT_value_123'

async function catalogKeys(): Promise<{ keys: string[]; etsyConnectable: boolean | undefined }> {
  vi.resetModules() // the catalog is built once per process; each case needs a fresh one
  const { accountDeps } = await import('../src/server/account-deps')
  const { catalog } = accountDeps()
  return { keys: catalog.providers.map((p) => p.manifest.key), etsyConnectable: catalog.get('etsy')?.connectable }
}

beforeEach(() => {
  vi.stubEnv('ETSY_API_KEY', '')
  vi.stubEnv('ETSY_SHARED_SECRET', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('web catalog and Etsy', () => {
  it('does not offer Etsy without the app key', async () => {
    expect((await catalogKeys()).keys).not.toContain('etsy')
  })

  it('offers Etsy as a connectable provider when both variables are set', async () => {
    vi.stubEnv('ETSY_API_KEY', KEY)
    vi.stubEnv('ETSY_SHARED_SECRET', SECRET)
    const { keys, etsyConnectable } = await catalogKeys()
    expect(keys).toContain('etsy')
    expect(etsyConnectable).toBe(true)
  })

  it('hides Etsy for a half-set or malformed key, logs the variable name once and never the value', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('ETSY_API_KEY', KEY)
    expect((await catalogKeys()).keys).not.toContain('etsy')
    vi.stubEnv('ETSY_SHARED_SECRET', 'bad value')
    expect((await catalogKeys()).keys).not.toContain('etsy')
    const written = log.mock.calls.flat().join('\n')
    expect(written).toMatch(/ETSY_/)
    expect(written).not.toContain(KEY)
    expect(written).not.toContain('bad value')
  })
})
