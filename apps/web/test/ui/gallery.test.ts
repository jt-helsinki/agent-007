import { describe, expect, it } from 'vitest'
import type { ProductImageDto } from '../../src/server/product-dto'
import { canMove, movedOrder, positionLabel, positionsFor, sortImages } from '../../src/lib/gallery'

const image = (id: string, position: number): ProductImageDto => ({
  id, productId: 'p', position, isPrimary: position === 0, kind: 'image', mime: 'image/jpeg', bytes: 100, sha256: 'x', state: 'ready', variants: [],
  urls: { original: `/api/images/${id}/original` }, createdAt: '2026-11-28T00:00:00.000Z',
})

describe('gallery reorder without drag and drop', () => {
  const images = [image('c', 2), image('a', 0), image('b', 1)]

  it('orders by position, ties by id', () => {
    expect(sortImages(images).map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })

  it('the first cannot move earlier and the last cannot move later', () => {
    expect(canMove(images, 'a', 'earlier')).toBe(false)
    expect(canMove(images, 'c', 'later')).toBe(false)
    expect(canMove(images, 'b', 'earlier')).toBe(true)
  })

  it('moving one place swaps with the neighbour and yields the whole order', () => {
    expect(movedOrder(images, 'b', 'later')).toEqual(['a', 'c', 'b'])
    expect(movedOrder(images, 'a', 'earlier')).toBeNull()
  })

  it('positions for the batch update are the index in the new order', () => {
    const order = movedOrder(images, 'c', 'earlier')!
    expect([...positionsFor(order).entries()]).toEqual([['a', 0], ['c', 1], ['b', 2]])
  })

  it('labels a position for assistive technology', () => {
    expect(positionLabel(images, 'b')).toBe('Photo 2 of 3')
  })
})
