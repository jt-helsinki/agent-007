import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(__dirname, '../src')

/** Files reachable from src/index.ts through relative imports. */
function graph(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen
  seen.add(file)
  const text = readFileSync(join(src, file), 'utf8')
  for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"]\.\/([\w.-]+\.ts)['"]/g)) graph(m[1]!, seen)
  return seen
}

describe('package root entry', () => {
  it('does not reach derive.ts or any @jsquash module', () => {
    const files = graph('index.ts')
    expect(files.has('derive.ts')).toBe(false)
    for (const f of files) expect(readFileSync(join(src, f), 'utf8'), f).not.toMatch(/@jsquash|globalThis\.ImageData\s*=/)
  })

  it('importing the root in a fresh Node process defines no ImageData and compiles no WebAssembly', () => {
    const script = `
      let compiled = 0
      for (const k of ['compile', 'instantiate']) { const f = WebAssembly[k]; WebAssembly[k] = (...a) => { compiled++; return f(...a) } }
      const m = await import(${JSON.stringify(join(src, 'index.ts'))})
      console.log(JSON.stringify({ imageData: typeof globalThis.ImageData, compiled, derive: 'deriveImage' in m }))`
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
    expect(JSON.parse(out)).toEqual({ imageData: 'undefined', compiled: 0, derive: false })
  })
})
