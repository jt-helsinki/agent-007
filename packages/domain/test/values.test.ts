import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as domain from '../src/index.ts'

const lists = (Object.entries(domain) as [string, unknown][]).filter(
  (entry): entry is [string, readonly string[]] => /^[A-Z_0-9]+$/.test(entry[0]) && Array.isArray(entry[1]) && entry[1].every((v) => typeof v === 'string'),
)

describe('value lists', () => {
  it('are non-empty and free of duplicates', () => {
    expect(lists.length).toBeGreaterThan(20)
    for (const [name, values] of lists) {
      expect(values.length, name).toBeGreaterThan(0)
      expect(new Set(values).size, name).toBe(values.length)
    }
  })
  it('keep the state machine lists of architecture section 6', () => {
    expect([...domain.PRODUCT_STATUSES]).toEqual(['UNLISTED', 'LISTED', 'SOLD'])
    expect([...domain.LISTING_DESIRED_STATES]).toEqual(['active', 'inactive'])
    expect([...domain.LISTING_OBSERVED_STATES]).toEqual(['unknown', 'draft', 'active', 'inactive', 'sold'])
    expect([...domain.LISTING_OPERATION_STATES]).toEqual(['idle', 'publishing', 'updating', 'delisting', 'failed'])
  })
})

describe('VALUE_LISTS', () => {
  it('names every list exported by values.ts (so the database wiring test cannot miss one)', () => {
    const source = readFileSync(join(import.meta.dirname, '../src/values.ts'), 'utf8')
    const declared = [...source.matchAll(/^export const ([A-Z_]+) = \[/gm)].map((m) => m[1]!)
    expect(declared.length).toBeGreaterThan(20)
    expect(Object.keys(domain.VALUE_LISTS).sort()).toEqual(declared.sort())
    for (const [name, values] of Object.entries(domain.VALUE_LISTS)) expect(values, name).toBe((domain as Record<string, unknown>)[name])
  })
})
