import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const src = join(root, 'src')

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))

/** Source without comments and string-free of nothing else: comments may mention forbidden words. */
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const FORBIDDEN: [string, RegExp][] = [
  ['a node: import', /['"]node:/],
  ['process', /\bprocess\b/],
  ['require(', /\brequire\s*\(/],
  ['a dynamic import()', /\bimport\s*\(/],
  ['crypto.getRandomValues', /getRandomValues/],
  ['crypto.randomUUID', /randomUUID/],
  ['Buffer', /\bBuffer\b/],
  ['fs', /\bfrom\s+['"](node:)?fs/],
  ['the clock', /\b(Date\.now|new Date\s*\(\s*\)|performance\.now)\b/],
  ['Math.random', /Math\.random/],
  ['process.env', /process\.env/],
]

describe('packages/domain is pure and runs in a browser', () => {
  const files = walk(src).filter((f) => f.endsWith('.ts'))

  it('scans something', () => {
    expect(files.length).toBeGreaterThan(8)
  })

  it('imports only relative modules and uses no node, clock, randomness or dynamic loading (recursively)', () => {
    for (const file of files) {
      const text = code(file)
      for (const match of text.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
        expect(match[1], `${file} imports ${match[1]}`).toMatch(/^\.\//)
      }
      for (const [what, pattern] of FORBIDDEN) expect(text, `${file} uses ${what}`).not.toMatch(pattern)
    }
  })

  it('declares no runtime dependency', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>
    expect(pkg.dependencies).toBeUndefined()
  })

  it('bundles for the browser with the repository Vite and the bundle references no node: module', async () => {
    const result = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        minify: false,
        target: 'es2023',
        lib: { entry: join(src, 'index.ts'), formats: ['es'], fileName: 'domain' },
        rollupOptions: { external: [] },
      },
    })
    const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => ('output' in r ? r.output : []))
    const text = outputs.map((o) => ('code' in o ? o.code : '')).join('\n')
    expect(text.length).toBeGreaterThan(5000)
    expect(text).not.toMatch(/node:/)
    expect(text).toMatch(/nextProductStatus/)
    expect(text).not.toMatch(/\bimport\s+.*\bfrom\s+['"]/) // a self-contained bundle: nothing is imported
  })
})
