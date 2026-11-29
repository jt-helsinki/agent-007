// Pure logic of the image gallery: the keyboard-friendly alternative to drag and drop (move earlier / later) and the order rules.
import type { ProductImageDto } from '../server/product-dto'

export type Direction = 'earlier' | 'later'

export const sortImages = (images: readonly ProductImageDto[]): ProductImageDto[] =>
  [...images].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

/** Whether the image can move that way (the first cannot move earlier, the last cannot move later). */
export function canMove(images: readonly ProductImageDto[], imageId: string, direction: Direction): boolean {
  const ordered = sortImages(images)
  const index = ordered.findIndex((i) => i.id === imageId)
  if (index < 0) return false
  return direction === 'earlier' ? index > 0 : index < ordered.length - 1
}

/** The new order of ids after moving one image one place; null when it cannot move. */
export function movedOrder(images: readonly ProductImageDto[], imageId: string, direction: Direction): string[] | null {
  const ids = sortImages(images).map((i) => i.id)
  const index = ids.indexOf(imageId)
  const target = direction === 'earlier' ? index - 1 : index + 1
  if (index < 0 || target < 0 || target >= ids.length) return null
  const next = [...ids]
  ;[next[index], next[target]] = [next[target]!, next[index]!]
  return next
}

/** Positions for the batch update of the images collection: id -> index in the new order. */
export const positionsFor = (order: readonly string[]): Map<string, number> => new Map(order.map((id, index) => [id, index]))

/** "Photo 2 of 5" / "Video 2 of 5" style position text for assistive technology and for the visible badge (the position counts photos and videos together). */
export const positionLabel = (images: readonly ProductImageDto[], imageId: string): string => {
  const ordered = sortImages(images)
  const index = ordered.findIndex((i) => i.id === imageId)
  return `${ordered[index]?.kind === 'video' ? 'Video' : 'Photo'} ${index + 1} of ${ordered.length}`
}
