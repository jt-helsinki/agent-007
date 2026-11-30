// Mutation-testing additions (task C10): collision ordering, index guards and the exact refusal message.
import { describe, expect, it } from 'vitest'
import { attachmentDisposition, downloadCollisionIndex, downloadFileName } from '../src/index.ts'

const permutations = <T>(xs: T[]): T[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest])))

describe('downloadCollisionIndex tie-break', () => {
  it('gives the same ranks for the same millisecond whatever the input order, by id code unit order', () => {
    const at = '2026-03-04T05:06:07.250Z'
    const ids = ['m', 'B', 'a', 'z']
    // Code unit order: 'B' < 'a' < 'm' < 'z'.
    for (const order of permutations(ids)) {
      const siblings = order.map((id) => ({ id, createdAt: at }))
      expect(['B', 'a', 'm', 'z'].map((id) => downloadCollisionIndex(id, siblings))).toEqual([1, 2, 3, 4])
    }
  })
  it('createdAt wins over id when the milliseconds differ', () => {
    const siblings = [{ id: 'a', createdAt: '2026-03-04T05:06:07.900Z' }, { id: 'z', createdAt: '2026-03-04T05:06:07.100Z' }]
    expect(downloadCollisionIndex('z', siblings)).toBe(1)
    expect(downloadCollisionIndex('a', siblings)).toBe(2)
  })
})

describe('downloadFileName index', () => {
  const at = '2026-03-04T05:06:07.000Z'
  it.each([[undefined], [0], [1], [-2], [1.5], [2.5], [Number.NaN], [Number.POSITIVE_INFINITY]])('adds no suffix for index %s', (index) => {
    const name = downloadFileName({ createdAt: at, slug: 'lamp', mime: 'image/png', ...(index === undefined ? {} : { index }) })
    // Infinity is not an integer either.
    expect(name).toBe('2026-03-04-050607-lamp.png')
  })
  it('adds -n for an integer above 1 only', () => {
    expect(downloadFileName({ createdAt: at, slug: 'lamp', mime: 'image/png', index: 2 })).toBe('2026-03-04-050607-lamp-2.png')
    expect(downloadFileName({ createdAt: at, slug: 'lamp', mime: 'video/mp4', index: 12 })).toBe('2026-03-04-050607-lamp-12.mp4')
  })
})

describe('attachmentDisposition', () => {
  it('names the refusal and accepts the boundary lengths', () => {
    expect(() => attachmentDisposition('a"b.jpg')).toThrow('unsafe download file name')
    expect(attachmentDisposition(`a${'b'.repeat(200)}`)).toBe(`attachment; filename="a${'b'.repeat(200)}"`)
    expect(() => attachmentDisposition(`a${'b'.repeat(201)}`)).toThrow('unsafe download file name')
  })
})
