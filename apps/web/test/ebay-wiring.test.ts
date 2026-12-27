// Task E02: the web offers eBay only for the environments whose keyset is configured, and a bad value never takes the account screens down or leaks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ID = 'AbCd1234EfGh5678'
const SECRET = 'sEcReT_value_123456'
const RUNAME = 'Some_RuName-abcdef'
const NAMES = ['EBAY_SANDBOX_CLIENT_ID', 'EBAY_SANDBOX_CLIENT_SECRET', 'EBAY_SANDBOX_RUNAME', 'EBAY_PRODUCTION_CLIENT_ID', 'EBAY_PRODUCTION_CLIENT_SECRET', 'EBAY_PRODUCTION_RUNAME']
const sandbox = () => {
  vi.stubEnv('EBAY_SANDBOX_CLIENT_ID', ID)
  vi.stubEnv('EBAY_SANDBOX_CLIENT_SECRET', SECRET)
  vi.stubEnv('EBAY_SANDBOX_RUNAME', RUNAME)
}

async function ebay() {
  vi.resetModules() // the catalog is built once per process; each case needs a fresh one
  const { accountDeps } = await import('../src/server/account-deps')
  const { catalog } = accountDeps()
  const found = catalog.get('ebay')
  return { keys: catalog.providers.map((p) => p.manifest.key), connectable: found?.connectable, environments: found ? [...found.manifest.environments] : undefined }
}

beforeEach(() => {
  for (const name of NAMES) vi.stubEnv(name, '')
  vi.stubEnv('ETSY_API_KEY', '')
  vi.stubEnv('ETSY_SHARED_SECRET', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('web catalog and eBay', () => {
  it('does not offer eBay without a keyset', async () => {
    expect((await ebay()).keys).not.toContain('ebay')
  })

  it('offers eBay as a connectable provider for the sandbox only when only the sandbox keyset is set', async () => {
    sandbox()
    expect(await ebay()).toMatchObject({ connectable: true, environments: ['sandbox'] })
  })

  it('offers eBay next to Etsy when both are configured', async () => {
    sandbox()
    vi.stubEnv('ETSY_API_KEY', 'AbCd1234EfGh5678IjKl9012')
    vi.stubEnv('ETSY_SHARED_SECRET', 'sEcReT_value_123')
    expect((await ebay()).keys).toEqual(expect.arrayContaining(['ebay', 'etsy']))
  })

  it('a malformed Etsy key does not hide eBay, and a malformed eBay keyset does not hide Etsy', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    sandbox()
    vi.stubEnv('ETSY_API_KEY', 'AbCd1234EfGh5678IjKl9012') // half set
    expect((await ebay()).keys).toContain('ebay')
    vi.stubEnv('ETSY_API_KEY', 'AbCd1234EfGh5678IjKl9012')
    vi.stubEnv('ETSY_SHARED_SECRET', 'sEcReT_value_123')
    vi.stubEnv('EBAY_SANDBOX_CLIENT_SECRET', 'bad value')
    const r = await ebay()
    expect(r.keys).toContain('etsy')
    expect(r.keys).not.toContain('ebay')
    expect(log).toHaveBeenCalled()
  })

  it('refuses the production keyset until the account-deletion endpoint exists (task E05): eBay is hidden and the variable names are logged once, never a value', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('EBAY_PRODUCTION_CLIENT_ID', ID)
    vi.stubEnv('EBAY_PRODUCTION_CLIENT_SECRET', SECRET)
    vi.stubEnv('EBAY_PRODUCTION_RUNAME', RUNAME)
    expect((await ebay()).keys).not.toContain('ebay')
    expect(log).toHaveBeenCalledTimes(1)
    const written = log.mock.calls.flat().join('\n')
    expect(written).toMatch(/EBAY_PRODUCTION_/)
    for (const value of [ID, SECRET, RUNAME]) expect(written).not.toContain(value)
  })

  it.each([
    ['a half-set keyset', () => { vi.stubEnv('EBAY_SANDBOX_CLIENT_ID', ID) }],
    ['a malformed secret', () => { sandbox(); vi.stubEnv('EBAY_SANDBOX_CLIENT_SECRET', 'bad value') }],
  ])('hides eBay for %s, logs the variable names ONCE and never a value', async (_name, arrange) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    arrange()
    expect((await ebay()).keys).not.toContain('ebay')
    expect(log).toHaveBeenCalledTimes(1)
    const written = log.mock.calls.flat().join('\n')
    expect(written).toMatch(/EBAY_/)
    for (const value of [ID, SECRET, RUNAME, 'bad value']) expect(written).not.toContain(value)
  })
})
