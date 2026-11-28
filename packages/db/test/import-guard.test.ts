import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../../..')
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === 'node_modules' || e.name === '.output' ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  )

describe('repository import guard', () => {
  it('keeps @marketplace/db/testing (it truncates tables) out of every application source tree', () => {
    const offenders: string[] = []
    for (const app of readdirSync(join(root, 'apps'))) {
      const src = join(root, 'apps', app, 'src')
      if (!existsSync(src)) continue
      for (const file of walk(src).filter((f) => /\.(ts|tsx|mts|js|mjs)$/.test(f))) {
        if (/@marketplace\/db\/testing|packages\/db\/src\/testing/.test(readFileSync(file, 'utf8'))) offenders.push(file.replace(root + '/', ''))
      }
    }
    expect(offenders).toEqual([])
  })
  it('scans something (the guard itself is not vacuous)', () => {
    expect(walk(join(root, 'apps', 'web', 'src')).length).toBeGreaterThan(10)
  })
})
