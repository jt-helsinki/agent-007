// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ImageGallery, type GalleryActions } from '../../src/components/app/image-gallery'
import { movedOrder } from '../../src/lib/gallery'
import type { ProductImageDto } from '../../src/server/product-dto'
import { renderInRouter } from './dom'
import { image } from './fixtures'

const noUploads = { items: [], add: vi.fn(), retry: vi.fn(), dismiss: vi.fn(), clearDone: vi.fn() }

function Host({ initial, actions }: { initial: ProductImageDto[]; actions?: Partial<GalleryActions> }) {
  const [images, setImages] = useState(initial)
  const full: GalleryActions = {
    setPrimary: async (id) => setImages((l) => l.map((i) => ({ ...i, isPrimary: i.id === id }))),
    move: async (id, direction) => {
      const order = movedOrder(images, id, direction)!
      setImages(order.map((oid, position) => ({ ...images.find((i) => i.id === oid)!, position })))
    },
    remove: async (id) => setImages((l) => l.filter((i) => i.id !== id)),
    ...actions,
  }
  return <ImageGallery images={images} status="ready" title="Brass holder" actions={full} uploads={noUploads} onRetryLoad={() => {}} />
}

const three = () => [image('a', 0), image('b', 1), image('c', 2)]

describe('ImageGallery', () => {
  it('has a keyboard-reachable Download link to the original with ?download=1 that is not client-routed, for the selected photo', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={three()} />)
    await user.click(await screen.findByRole('button', { name: 'Photo 2 of 3' }))
    const link = screen.getByRole('link', { name: 'Download photo 2 of 3' })
    expect(link.getAttribute('href')).toBe('/api/images/b/original?download=1')
    expect(link.hasAttribute('download')).toBe(true)
    link.focus()
    expect(document.activeElement).toBe(link)
  })


  it('reorders with the Move buttons and keeps keyboard focus', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={three()} />)
    await user.click(await screen.findByRole('button', { name: 'Photo 2 of 3' }))
    const later = screen.getByRole('button', { name: 'Move later' })
    later.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('gallery-status').textContent).toMatch(/Moved later\. Now 3 of 3/))
    // The photo is now last, so "Move later" is unavailable: focus must have moved to the sibling button, not been dropped.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move earlier' })))
    expect(screen.getByRole('button', { name: 'Move later' }).getAttribute('aria-disabled')).toBe('true')
  })

  it('action buttons stay in the tab order (aria-disabled, not disabled) and ignore presses while unavailable', async () => {
    const user = userEvent.setup()
    const move = vi.fn(async () => {})
    await renderInRouter(<Host initial={three()} actions={{ move }} />)
    const earlier = await screen.findByRole('button', { name: 'Move earlier' })
    expect(earlier.getAttribute('aria-disabled')).toBe('true')
    expect((earlier as HTMLButtonElement).disabled).toBe(false)
    earlier.focus()
    await user.keyboard('{Enter}')
    expect(move).not.toHaveBeenCalled()
  })

  it('marks the selected thumbnail with aria-pressed', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={three()} />)
    const first = await screen.findByRole('button', { name: /Photo 1 of 3/ })
    expect(first.getAttribute('aria-pressed')).toBe('true')
    await user.click(screen.getByRole('button', { name: 'Photo 3 of 3' }))
    expect(screen.getByRole('button', { name: 'Photo 3 of 3' }).getAttribute('aria-pressed')).toBe('true')
    expect(first.getAttribute('aria-pressed')).toBe('false')
  })

  it('a failed removal keeps the dialog open and shows the reason inside it', async () => {
    const user = userEvent.setup()
    const remove = vi.fn(async () => { throw new Error('The photos changed elsewhere. The change was undone.') })
    await renderInRouter(<Host initial={three()} actions={{ remove }} />)
    await user.click(await screen.findByRole('button', { name: 'Remove…' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(screen.getByRole('button', { name: 'Remove photo' }))
    await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toMatch(/changed elsewhere/))
    expect(dialog.isConnected).toBe(true)
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('after a successful removal focus goes to the new selected thumbnail', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={three()} />)
    await user.click(await screen.findByRole('button', { name: 'Remove…' }))
    await user.click(await screen.findByRole('button', { name: 'Remove photo' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Photo 1 of 2/ })), { timeout: 2000 })
  })

  it('after removing the last photo focus goes to Add photos or videos', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={[image('a', 0)]} />)
    await user.click(await screen.findByRole('button', { name: 'Remove…' }))
    await user.click(await screen.findByRole('button', { name: 'Remove photo' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add photos or videos' })), { timeout: 2000 })
  })

  it('keeps a persistent upload summary live region', async () => {
    await renderInRouter(<Host initial={three()} />)
    const region = await screen.findByTestId('upload-summary')
    expect(region.getAttribute('role')).toBe('status')
  })

  it('a processing photo shows a plain Processing state, no image element and no broken thumbnail', async () => {
    const processing = image('p1', 0, { state: 'processing', urls: { original: '/api/images/p1/original' } })
    await renderInRouter(<Host initial={[processing, image('b', 1)]} />)
    expect((await screen.findAllByRole('status')).some((node) => node.textContent?.includes('Processing'))).toBe(true)
    expect(document.querySelector('img[src="/api/images/p1/original"]')).toBeNull()
    expect(document.querySelector('img[src*="/p1/"]')).toBeNull()
  })
})
