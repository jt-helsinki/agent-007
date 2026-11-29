import { useCallback, useEffect, useRef, useState } from 'react'
import { isVideoFile, MAX_IMAGES } from '@/lib/limits'
import { precheckFile, uploadImage, type UploadOutcome } from '@/lib/upload'

export type UploadItem = {
  key: string
  file: File
  name: string
  state: 'queued' | 'uploading' | 'done' | 'error'
  progress: number
  message?: string
  retryable?: boolean
  /** The photo was stored but thumbnails could not be made (derivatives_failed), or the gallery could not refresh afterwards. */
  warning?: string
}

type Uploader = (productId: string, file: File, options: { onProgress: (fraction: number) => void }) => Promise<UploadOutcome>

let counter = 0

/** "2 of 3 photos added, 1 failed": the text of the upload summary live region. */
export function uploadSummary(items: readonly UploadItem[]): string {
  if (items.length === 0) return ''
  const done = items.filter((i) => i.state === 'done').length
  const failed = items.filter((i) => i.state === 'error').length
  const waiting = items.length - done - failed
  const videos = items.filter((i) => isVideoFile(i.file)).length
  const noun = videos === 0 ? 'photo' : videos === items.length ? 'video' : 'file'
  const base = `${done} of ${items.length} ${items.length === 1 ? noun : `${noun}s`} added`
  return `${base}${failed ? `, ${failed} failed` : ''}${waiting ? `, ${waiting} in progress` : ''}`
}

/**
 * One photo at a time (the server processes one at a time and answers 503 `busy` otherwise). Each file keeps its own result: a failure never
 * discards the photos that were stored. A stored photo is marked DONE first; only then does `onStored` refresh the gallery, and a failing
 * refresh is shown as a warning on that item, never as a failed upload (so nobody retries and stores a duplicate).
 * Mount it ABOVE the tab panels: switching tabs must not drop a running upload.
 */
export function useUploadQueue({ productId, currentCount, onStored, uploader = uploadImage }: {
  productId: string
  currentCount: number
  onStored: () => void | Promise<void>
  uploader?: Uploader
}) {
  const [items, setItems] = useState<UploadItem[]>([])
  const running = useRef(false)
  const onStoredRef = useRef(onStored)
  onStoredRef.current = onStored

  const patch = useCallback((key: string, change: Partial<UploadItem>) => setItems((list) => list.map((i) => (i.key === key ? { ...i, ...change } : i))), [])

  const add = useCallback((files: File[]) => {
    setItems((list) => {
      let room = Math.max(0, MAX_IMAGES - currentCount - list.filter((i) => i.state === 'queued' || i.state === 'uploading').length)
      const added: UploadItem[] = files.map((file) => {
        const key = `u${++counter}`
        const early = precheckFile(file)
        if (early) return { key, file, name: file.name, state: 'error', progress: 0, message: early.message, retryable: false }
        if (room <= 0) return { key, file, name: file.name, state: 'error', progress: 0, message: `A product can have at most ${MAX_IMAGES} photos and videos.`, retryable: false }
        room -= 1
        return { key, file, name: file.name, state: 'queued', progress: 0 }
      })
      return [...list, ...added]
    })
  }, [currentCount])

  const retry = useCallback((key: string) => patch(key, { state: 'queued', progress: 0, message: undefined }), [patch])
  const dismiss = useCallback((key: string) => setItems((list) => list.filter((i) => i.key !== key)), [])
  const clearDone = useCallback(() => setItems((list) => list.filter((i) => i.state !== 'done')), [])

  useEffect(() => {
    if (running.current) return
    const next = items.find((i) => i.state === 'queued')
    if (!next) return
    running.current = true
    patch(next.key, { state: 'uploading', progress: 0 })
    void (async () => {
      let outcome: UploadOutcome
      try {
        outcome = await uploader(productId, next.file, { onProgress: (progress) => patch(next.key, { progress }) })
      } catch {
        outcome = { ok: false, code: undefined, status: 0, message: 'The upload failed. Try again.', retryable: true }
      }
      if (outcome.ok) {
        patch(next.key, { state: 'done', progress: 1, warning: outcome.derivativesFailed ? 'Stored, but thumbnails could not be made. The original is shown instead.' : undefined })
        try {
          await onStoredRef.current()
        } catch {
          patch(next.key, { warning: 'Stored. The photo and video list could not refresh: reload the page to see it.' })
        }
      } else patch(next.key, { state: 'error', message: outcome.message, retryable: outcome.retryable })
      running.current = false
      setItems((list) => [...list]) // wake the effect for the next queued file
    })()
  }, [items, productId, uploader, patch])

  return { items, add, retry, dismiss, clearDone, busy: items.some((i) => i.state === 'queued' || i.state === 'uploading') }
}
