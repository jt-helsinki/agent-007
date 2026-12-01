import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const src = join(root, 'src')
const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join(src, f))
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('packages/integrations is a pure contract', () => {
  it('scans the sources', () => {
    expect(files.length).toBeGreaterThan(20)
  })
  it('imports only relative modules, @marketplace/domain and zod', () => {
    for (const file of files) {
      for (const m of code(file).matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
        expect(m[1], `${file} imports ${m[1]}`).toMatch(/^(\.{1,2}\/|@marketplace\/domain$|zod$)/)
      }
      expect(code(file), file).not.toMatch(/\b(?:process\.env|fetch\s*\(|XMLHttpRequest|require\s*\(|import\s*\()/)
      expect(code(file), file).not.toMatch(/['"]node:/)
    }
  })
  it('declares only workspace, zod and dev dependencies, exact-pinned, no install scripts', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string>; scripts: Record<string, string> }
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@marketplace/domain', 'zod'])
    for (const [name, version] of [...Object.entries(pkg.dependencies), ...Object.entries(pkg.devDependencies)]) expect(version, name).toMatch(/^(workspace:\*|\d+\.\d+\.\d+)$/)
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) expect(pkg.scripts[hook]).toBeUndefined()
  })
  it('keeps the mock provider and the contract suite free of timers, real time and randomness', () => {
    const own = files.filter((f) => /\/(mock|suite|providers)\//.test(f))
    expect(own.length).toBeGreaterThan(8)
    for (const file of own) expect(code(file), file).not.toMatch(/\b(?:Date\.now|Math\.random|setTimeout|setInterval|setImmediate|queueMicrotask|performance\.now|crypto\.)|new Date\(\)/)
  })
  it('keeps the mock and the suite out of the package root', () => {
    expect(readFileSync(join(src, 'index.ts'), 'utf8')).not.toMatch(/mock|suite/)
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { exports: Record<string, string> }
    expect(pkg.exports).toEqual({ '.': './src/index.ts', './mock': './src/mock/index.ts', './providers': './src/providers/index.ts', './suite': './src/suite/index.ts' })
  })
  it('names no real marketplace and no database, auth or app package in code or docs strings', () => {
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toMatch(/\b(ebay|etsy|shopify|woocommerce|amazon)\b/i)
      expect(text, file).not.toMatch(/@marketplace\/(db|storage|worker|web)|better-auth|apps\//)
    }
  })
})
