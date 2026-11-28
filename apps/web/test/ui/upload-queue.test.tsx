// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { uploadSummary, useUploadQueue, type UploadItem } from '../../src/hooks/use-upload-queue'
import type { UploadOutcome } from '../../src/lib/upload'
import './dom'

const png = (name = 'a.png') => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' })
const ok = (): UploadOutcome => ({ ok: true, image: { id: 'i', state: 'ready' } as never, productVersion: 2, derivativesFailed: false })

describe('upload queue', () => {
  it('marks a stored photo DONE before the gallery refresh finishes, and uploads it once', async () => {
    let finishRefresh!: () => void
    const onStored = vi.fn(() => new Promise<void>((resolve) => (finishRefresh = resolve)))
    const uploader = vi.fn(async () => ok())
    const { result } = renderHook(() => useUploadQueue({ productId: 'p', currentCount: 0, onStored, uploader }))
    act(() => result.current.add([png()]))
    await waitFor(() => expect(onStored).toHaveBeenCalled())
    expect(result.current.items[0]?.state).toBe('done') // refresh still pending
    await act(async () => finishRefresh())
    expect(uploader).toHaveBeenCalledTimes(1)
  })

  it('a failing refresh is a warning on the item, not a failed upload (no retry, no duplicate)', async () => {
    const uploader = vi.fn(async () => ok())
    const { result } = renderHook(() => useUploadQueue({ productId: 'p', currentCount: 0, onStored: async () => { throw new Error('refetch failed') }, uploader }))
    act(() => result.current.add([png()]))
    await waitFor(() => expect(result.current.items[0]?.warning).toMatch(/could not refresh/))
    expect(result.current.items[0]?.state).toBe('done')
    expect(uploader).toHaveBeenCalledTimes(1)
  })

  it('keeps successes when another file fails, and offers retry for a busy server', async () => {
    const uploader = vi.fn()
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce({ ok: false, code: 'busy', status: 503, message: 'busy', retryable: true } satisfies UploadOutcome)
    const { result } = renderHook(() => useUploadQueue({ productId: 'p', currentCount: 0, onStored: async () => {}, uploader }))
    act(() => result.current.add([png('a.png'), png('b.png')]))
    await waitFor(() => expect(result.current.items.map((i) => i.state)).toEqual(['done', 'error']))
    expect(result.current.items[1]?.retryable).toBe(true)
  })

  it('rejects a wrong file type before any request', () => {
    const uploader = vi.fn()
    const { result } = renderHook(() => useUploadQueue({ productId: 'p', currentCount: 0, onStored: async () => {}, uploader }))
    act(() => result.current.add([new File(['x'], 'n.txt', { type: 'text/plain' })]))
    expect(result.current.items[0]?.state).toBe('error')
    expect(uploader).not.toHaveBeenCalled()
  })

  it('summarises the queue for the live region', () => {
    const item = (state: UploadItem['state']): UploadItem => ({ key: state + Math.random(), file: png(), name: 'x', state, progress: 0 })
    expect(uploadSummary([item('done'), item('done'), item('error')])).toBe('2 of 3 photos added, 1 failed')
    expect(uploadSummary([])).toBe('')
  })
})

describe('upload limits match the server', () => {
  it('the browser cap equals the server web image limit', async () => {
    const { WEB_IMAGE_LIMITS } = await import('../../src/server/image-derive')
    const { MAX_UPLOAD_BYTES } = await import('../../src/lib/limits')
    expect(MAX_UPLOAD_BYTES).toBe(WEB_IMAGE_LIMITS.maxBytes)
  })
})
