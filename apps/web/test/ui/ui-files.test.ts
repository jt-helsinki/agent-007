import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Guard: production UI code never ships fixtures, and never reads the database or secrets from the browser bundle.
const SRC = join(process.cwd(), 'src')
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx)$/.test(name) ? [path] : []
  })
}

describe('client code hygiene', () => {
  it('contains no fictional fixtures and no direct database or auth-secret access in browser-side UI code', () => {
    const client = files(SRC).filter((f) => /[\\/](components|hooks|lib|routes)[\\/]/.test(f) && !/[\\/]routes[\\/]api\./.test(f))
    expect(client.length).toBeGreaterThan(10)
    for (const file of client) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toMatch(/owner@example\.test|Brass candle holder, pair/)
      expect(text, file).not.toMatch(/BETTER_AUTH_SECRET|DATABASE_URL/)
      expect(text, file).not.toMatch(/from ['"]@marketplace\/db['"]/)
    }
  })
})
