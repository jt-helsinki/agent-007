// @vitest-environment jsdom
// Video in the gallery and the upload picker (task C09). jsdom only: it proves structure, names, focus and the URLs the browser would
// request; it does NOT play a video (jsdom has no media pipeline). Real browser playback is not covered by an automated test.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_WEB_VIDEO_MAX_BYTES } from '@marketplace/storage'
import { ImageGallery, type GalleryActions } from '../../src/components/app/image-gallery'
import { useUploadQueue, uploadSummary, type UploadItem } from '../../src/hooks/use-upload-queue'
import { positionLabel } from '../../src/lib/gallery'
import { isVideoFile, MAX_VIDEO_UPLOAD_BYTES, ACCEPTED_MEDIA_TYPES } from '../../src/lib/limits'
import { messageForCode } from '../../src/lib/messages'
import { precheckFile, uploadImage } from '../../src/lib/upload'
import type { ProductImageDto } from '../../src/server/product-dto'
import { renderHook, act } from '@testing-library/react'
import { axeViolations, renderInRouter } from './dom'
import { image, video } from './fixtures'

const noUploads = { items: [] as UploadItem[], add: vi.fn(), retry: vi.fn(), dismiss: vi.fn(), clearDone: vi.fn() }

function Host({ initial, actions }: { initial: ProductImageDto[]; actions?: Partial<GalleryActions> }) {
  const [images, setImages] = useState(initial)
  const full: GalleryActions = {
    setPrimary: async (id) => setImages((l) => l.map((i) => ({ ...i, isPrimary: i.id === id }))),
    move: async () => {},
    remove: async (id) => setImages((l) => l.filter((i) => i.id !== id)),
    ...actions,
  }
  return <ImageGallery images={images} status="ready" title="Brass holder" actions={full} uploads={noUploads} onRetryLoad={() => {}} />
}
const mixed = () => [image('a', 0), video('v', 1), image('c', 2, { isPrimary: false })]

describe('gallery with a video', () => {
  it('shows a video tile with an icon and NO thumbnail image, named "Video 2 of 3", beside photo tiles', async () => {
    await renderInRouter(<Host initial={mixed()} />)
    const tile = await screen.findByRole('button', { name: 'Video 2 of 3' })
    expect(within(tile).getByTestId('video-tile')).toBeTruthy()
    expect(tile.querySelector('img')).toBeNull()
    expect(tile.querySelector('svg')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Photo 1 of 3, primary' }).querySelector('img')).not.toBeNull()
    expect(positionLabel(mixed(), 'v')).toBe('Video 2 of 3')
    expect(document.querySelector('img[src*="/v/"]')).toBeNull()
  })

  it('selecting the tile shows a native player on the authenticated URL: controls, preload=metadata, no autoplay, no poster, an accessible name', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={mixed()} />)
    await user.click(await screen.findByRole('button', { name: 'Video 2 of 3' }))
    const player = document.querySelector('video')!
    expect(player).not.toBeNull()
    expect(player.getAttribute('src')).toBe('/api/images/v/original')
    expect(player.hasAttribute('controls')).toBe(true)
    expect(player.getAttribute('preload')).toBe('metadata')
    expect(player.hasAttribute('autoplay')).toBe(false)
    expect(player.hasAttribute('poster')).toBe(false)
    expect(player.getAttribute('aria-label')).toBe('Brass holder, video 2 of 3')
    expect(document.querySelector('img[alt^="Brass holder, video"]')).toBeNull()
    // switching back to a photo removes the player (no background playback)
    await user.click(screen.getByRole('button', { name: 'Photo 1 of 3, primary' }))
    expect(document.querySelector('video')).toBeNull()
  })

  it('a video is ready at once: it never shows the Processing state or the thumbnails warning', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={[video('v', 0, { state: 'ready' })]} />)
    await user.click(await screen.findByRole('button', { name: 'Video 1 of 1' }))
    expect(screen.queryByText('Processing')).toBeNull()
    expect(screen.queryByText(/Thumbnails are missing/)).toBeNull()
  })

  it('Download is a real link to the original with ?download=1 for the selected video, named for assistive technology', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={mixed()} />)
    await user.click(await screen.findByRole('button', { name: 'Video 2 of 3' }))
    const link = screen.getByRole('link', { name: 'Download video 2 of 3' })
    expect(link.getAttribute('href')).toBe('/api/images/v/original?download=1')
    expect(link.hasAttribute('download')).toBe(true)
  })

  it('a video cannot be made primary: the button is aria-disabled (still focusable), pressing it does nothing, and the reason is stated', async () => {
    const user = userEvent.setup()
    const setPrimary = vi.fn(async () => {})
    await renderInRouter(<Host initial={mixed()} actions={{ setPrimary }} />)
    await user.click(await screen.findByRole('button', { name: 'Video 2 of 3' }))
    const button = screen.getByRole('button', { name: 'Set as primary' })
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect((button as HTMLButtonElement).disabled).toBe(false)
    button.focus()
    await user.keyboard('{Enter}')
    expect(setPrimary).not.toHaveBeenCalled()
    expect(screen.getByText(/A video cannot be the primary media/)).toBeTruthy()
  })

  it('removing a video says video in the dialog and the status message', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={mixed()} />)
    await user.click(await screen.findByRole('button', { name: 'Video 2 of 3' }))
    await user.click(screen.getByRole('button', { name: 'Remove…' }))
    expect(await screen.findByText('Remove this video?')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Remove video' }))
    await waitFor(() => expect(screen.getByTestId('gallery-status').textContent).toBe('Video removed.'))
  })

  it('wording says photos and videos: heading, add button, empty state and the limits line (types, both caps, 24)', async () => {
    await renderInRouter(<Host initial={mixed()} />)
    expect((await screen.findByRole('heading', { name: /Photos and videos/ })).textContent).toContain('(3/24)')
    expect(screen.getByRole('button', { name: 'Add photos or videos' })).toBeTruthy()
    expect(screen.getByText(/MP4, MOV or WebM, up to 200 MB each/)).toBeTruthy()
    expect(screen.getByText(/Up to 24 photos and videos per product/)).toBeTruthy()
  })

  it('has no axe violations with a video selected (light and dark)', async () => {
    const user = userEvent.setup()
    const { container } = await renderInRouter(<main><Host initial={mixed()} /></main>)
    await user.click(await screen.findByRole('button', { name: 'Video 2 of 3' }))
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
})

describe('upload picker and queue for video', () => {
  const file = (name: string, type: string, size = 10) => new File([new Uint8Array(size)], name, { type })

  it('the picker accepts the three video types and extensions besides the photo types', () => {
    for (const t of ['video/mp4', 'video/quicktime', 'video/webm', '.mp4', '.mov', '.webm', 'image/jpeg']) expect(ACCEPTED_MEDIA_TYPES as readonly string[]).toContain(t)
    expect(ACCEPTED_MEDIA_TYPES as readonly string[]).not.toContain('video/x-matroska')
  })

  it('classifies a file as video by type, or by extension when the system reports no type; other types are not video', () => {
    expect(isVideoFile(file('a.mp4', 'video/mp4'))).toBe(true)
    expect(isVideoFile(file('a.MOV', ''))).toBe(true)
    expect(isVideoFile(file('a.webm', 'application/octet-stream'))).toBe(true)
    expect(isVideoFile(file('a.mkv', 'video/x-matroska'))).toBe(false)
    expect(isVideoFile(file('a.mp4', 'text/html'))).toBe(false)
    expect(isVideoFile(file('a.jpg', 'image/jpeg'))).toBe(false)
  })

  it('precheck: the video cap is 200 MiB (equal to the server default), photos keep 20 MB; empty and oversize videos are refused with clear sentences', () => {
    expect(MAX_VIDEO_UPLOAD_BYTES).toBe(DEFAULT_WEB_VIDEO_MAX_BYTES)
    expect(precheckFile({ type: 'video/mp4', size: MAX_VIDEO_UPLOAD_BYTES, name: 'a.mp4' })).toBeNull()
    expect(precheckFile({ type: 'video/mp4', size: MAX_VIDEO_UPLOAD_BYTES + 1, name: 'a.mp4' })).toEqual({ code: 'video_too_large', message: messageForCode('video_too_large') })
    expect(precheckFile({ type: 'video/webm', size: 0, name: 'a.webm' })?.code).toBe('video_empty')
    expect(precheckFile({ type: 'image/png', size: 30 * 1024 * 1024, name: 'a.png' })?.code).toBe('image_too_large')
    expect(messageForCode('video_too_large')).toMatch(/upload limit/)
    expect(messageForCode('video_unsupported_type')).toMatch(/MP4, MOV and WebM/)
    expect(messageForCode('video_not_primary')).toMatch(/photo/)
    expect(messageForCode('too_many_images')).toMatch(/24 photos and videos/)
  })

  it('uploadImage sends a video as the RAW body with its declared type, and a photo as multipart', async () => {
    const sent: unknown[] = []
    const headers: Array<[string, string]> = []
    const makeXhr = () => {
      const xhr: any = { status: 201, responseText: JSON.stringify({ image: { id: 'i', state: 'ready', kind: 'video' }, productVersion: 3 }), upload: { onprogress: null }, withCredentials: false,
        open() {}, setRequestHeader(n: string, v: string) { headers.push([n, v]) }, send(body: unknown) { sent.push(body); xhr.onload() }, abort() {} }
      return xhr
    }
    const clip = file('clip.mov', 'video/quicktime')
    const result = await uploadImage('p', clip, { createXhr: makeXhr })
    expect(result.ok).toBe(true)
    expect(sent[0]).toBe(clip)
    expect(headers).toEqual([['Content-Type', 'video/quicktime']])
    await uploadImage('p', file('a.png', 'image/png'), { createXhr: makeXhr })
    expect(sent[1]).toBeInstanceOf(FormData)
    await uploadImage('p', file('x.webm', ''), { createXhr: makeXhr })
    expect(headers.at(-1)).toEqual(['Content-Type', 'application/octet-stream'])
  })

  it('the queue refuses an oversize video before any request and counts videos and photos together toward 24', async () => {
    const uploader = vi.fn(async () => ({ ok: true as const, image: { id: 'i', state: 'ready' } as never, productVersion: 2, derivativesFailed: false }))
    const { result } = renderHook(() => useUploadQueue({ productId: 'p', currentCount: 23, onStored: async () => {}, uploader }))
    act(() => result.current.add([{ ...file('big.mp4', 'video/mp4'), name: 'big.mp4', type: 'video/mp4', size: MAX_VIDEO_UPLOAD_BYTES + 1 } as unknown as File]))
    expect(result.current.items[0]).toMatchObject({ state: 'error', message: messageForCode('video_too_large'), retryable: false })
    expect(uploader).not.toHaveBeenCalled()
    act(() => result.current.add([file('ok.mp4', 'video/mp4'), file('two.mp4', 'video/mp4')]))
    await waitFor(() => expect(result.current.items[2]?.state).toBe('error'))
    expect(result.current.items[2]?.message).toBe('A product can have at most 24 photos and videos.')
  })

  it('the upload summary names videos, photos or files', () => {
    const item = (f: File, state: UploadItem['state']): UploadItem => ({ key: Math.random().toString(), file: f, name: f.name, state, progress: 0 })
    const v = file('a.mp4', 'video/mp4')
    const p = file('a.png', 'image/png')
    expect(uploadSummary([item(v, 'done')])).toBe('1 of 1 video added')
    expect(uploadSummary([item(v, 'done'), item(v, 'queued')])).toBe('1 of 2 videos added, 1 in progress')
    expect(uploadSummary([item(v, 'done'), item(p, 'error')])).toBe('1 of 2 files added, 1 failed')
    expect(uploadSummary([item(p, 'done')])).toBe('1 of 1 photo added')
  })
})
