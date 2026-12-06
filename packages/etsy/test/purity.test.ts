// The Etsy package stays a pure adapter (decision #131: not wired): no database, storage, worker, web or auth imports, no environment, and the fake is not in the root export.
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const src = new URL('../src/', import.meta.url)
const files = (dir: URL): URL[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(new URL(`${e.name}/`, dir)) : [new URL(e.name, dir)]))

describe('packages/etsy purity', () => {
  const sources = files(src).filter((f) => f.pathname.endsWith('.ts')).map((f) => ({ name: f.pathname.split('/src/')[1]!, text: readFileSync(f, 'utf8') }))

  it('imports only domain, integrations, zod and node:crypto', () => {
    for (const { name, text } of sources) {
      for (const m of text.matchAll(/from '([^'.][^']*)'/g)) expect(['@marketplace/domain', '@marketplace/integrations', '@marketplace/integrations/providers', 'zod', 'node:crypto'], `${name} imports ${m[1]}`).toContain(m[1])
    }
  })

  it('never reads the environment and never touches the network or disk itself', () => {
    for (const { name, text } of sources) expect(text, name).not.toMatch(/process\.env|node:fs|node:net|node:http|globalThis\.fetch|\bXMLHttpRequest\b/)
  })

  it('does not export the fake from the package root', () => {
    expect(readFileSync(new URL('index.ts', src), 'utf8')).not.toMatch(/^\s*(export|import)\b.*fake/im)
  })
})
