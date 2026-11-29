// The single readiness rule for the image DTO (task C03; docs/ui-data-contract.md): ready only when uploaded AND variants exist.
import { describe, expect, it } from 'vitest'
import { toImageDto } from '../src/server/product-dto'

const variant = { variant: 'thumb-320', key: 'derivatives/a/b/c/thumb-320.png', mime: 'image/png', width: 10, height: 5, bytes: 100, sha256: 'a'.repeat(64), recipe: 'v1|x' }
const row = (over: Record<string, unknown>) =>
  ({ id: 'i', workspaceId: 'w', productId: 'p', storageKey: 'originals/a/b/c.png', sha256: 'b'.repeat(64), mime: 'image/png', bytes: 5, position: 0, isPrimary: true, uploadState: 'uploaded', variants: [variant], createdAt: new Date(0), updatedAt: new Date(0), ...over }) as never

describe('ProductImageDto.state', () => {
  it('pending is processing, uploaded with variants is ready, failed is derivatives_failed', () => {
    expect(toImageDto(row({ uploadState: 'pending', variants: [] })).state).toBe('processing')
    expect(toImageDto(row({})).state).toBe('ready')
    expect(toImageDto(row({ uploadState: 'failed', variants: [] })).state).toBe('derivatives_failed')
  })
  it('uploaded WITHOUT valid variants is not ready (processing), and a malformed variants value reads as none', () => {
    expect(toImageDto(row({ variants: [] })).state).toBe('processing')
    expect(toImageDto(row({ variants: [{ variant: 'thumb-320' }] })).state).toBe('processing')
  })
  it('a processing image lists only the original url (no variant urls to break)', () => {
    const dto = toImageDto(row({ uploadState: 'pending', variants: [] }))
    expect(Object.keys(dto.urls)).toEqual(['original'])
  })
})
