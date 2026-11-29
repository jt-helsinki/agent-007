import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle, Download01, Image01, Star01, Trash01, UploadCloud02, VideoRecorder, XClose } from '@untitledui/icons'
import { useEffect, useRef, useState } from 'react'
import { FileTrigger } from 'react-aria-components'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { formatBytes } from '@/lib/format'
import { canMove, positionLabel, type Direction } from '@/lib/gallery'
import { ACCEPTED_MEDIA_TYPES, MAX_IMAGES, MAX_UPLOAD_MB, MAX_VIDEO_UPLOAD_MB } from '@/lib/limits'
import { uploadSummary, type UploadItem } from '@/hooks/use-upload-queue'
import type { ProductImageDto } from '@/server/product-dto'
import { cx } from '@/utils/cx'
import { ConfirmDialog } from './confirm-dialog'
import { ErrorState, Notice, Skeleton } from './states'

export type GalleryActions = {
  setPrimary: (imageId: string) => Promise<void>
  move: (imageId: string, direction: Direction) => Promise<void>
  remove: (imageId: string) => Promise<void>
}

type Uploads = {
  items: UploadItem[]
  add: (files: File[]) => void
  retry: (key: string) => void
  dismiss: (key: string) => void
  clearDone: () => void
}

/**
 * Photos and videos of a product (task C09): large view (a photo, or a native video player for a video), thumbnails, upload, order and primary. Drag and drop is NOT the only way to reorder: every photo has
 * "Move earlier" and "Move later" buttons. The action buttons stay FOCUSABLE while a change is pending or unavailable (aria-disabled, the
 * handler ignores the press), so keyboard focus is never dropped; when a move button becomes unavailable focus goes to its sibling.
 */
export function ImageGallery({ images, status, error, title, actions, uploads, onRetryLoad }: {
  images: ProductImageDto[]
  status: 'loading' | 'error' | 'ready'
  error?: string
  title: string
  actions: GalleryActions
  uploads: Uploads
  onRetryLoad: () => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [confirmError, setConfirmError] = useState<string | undefined>()
  const [pending, setPending] = useState(false)
  const [focusTick, setFocusTick] = useState(0)
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const earlierRef = useRef<HTMLDivElement>(null)
  const laterRef = useRef<HTMLDivElement>(null)
  const addRef = useRef<HTMLSpanElement>(null)
  const thumbs = useRef(new Map<string, HTMLButtonElement>())
  // Focus to restore once the new list is on screen.
  const pendingFocus = useRef<{ kind: 'move'; id: string; direction: Direction } | { kind: 'thumb'; id: string } | { kind: 'add' } | null>(null)

  const selected = images.find((i) => i.id === selectedId) ?? images[0]
  useEffect(() => {
    if (selected && selected.id !== selectedId) setSelectedId(selected.id)
  }, [selected, selectedId])

  useEffect(() => {
    const target = pendingFocus.current
    if (!target) return
    pendingFocus.current = null
    if (target.kind === 'move') {
      const sibling = target.direction === 'earlier' ? laterRef : earlierRef
      const same = target.direction === 'earlier' ? earlierRef : laterRef
      ;(canMove(images, target.id, target.direction) ? same : sibling).current?.querySelector('button')?.focus()
      return
    }
    // After a removal the dialog closes and the library restores focus to the Remove button a moment later: place focus after that.
    setTimeout(() => {
      if (target.kind === 'thumb') (thumbs.current.get(target.id) ?? addRef.current?.querySelector('button'))?.focus()
      else addRef.current?.querySelector('button')?.focus()
    }, 80)
  }, [images, focusTick])

  async function run(label: string, work: () => Promise<void>): Promise<boolean> {
    if (pending) return false
    setPending(true)
    setMessage(null)
    try {
      await work()
      setMessage({ tone: 'ok', text: label })
      return true
    } catch (e) {
      setMessage({ tone: 'error', text: e instanceof Error && e.message ? e.message : 'The change was not saved.' })
      return false
    } finally {
      setPending(false)
    }
  }

  async function confirmRemove() {
    if (!selected || pending) return
    const index = images.findIndex((i) => i.id === selected.id)
    const neighbour = images[index + 1] ?? images[index - 1]
    setPending(true)
    setConfirmError(undefined)
    pendingFocus.current = neighbour ? { kind: 'thumb', id: neighbour.id } : { kind: 'add' }
    try {
      await actions.remove(selected.id)
      if (neighbour) setSelectedId(neighbour.id)
      setMessage({ tone: 'ok', text: selected.kind === 'video' ? 'Video removed.' : 'Photo removed.' })
      setConfirming(false)
      setFocusTick((t) => t + 1)
    } catch (e) {
      pendingFocus.current = null
      setConfirmError(e instanceof Error && e.message ? e.message : 'It was not removed.') // the dialog stays open with the reason
    } finally {
      setPending(false)
    }
  }

  const index = selected ? images.findIndex((i) => i.id === selected.id) : -1
  const inProgress = uploads.items.filter((i) => i.state === 'queued' || i.state === 'uploading').length
  const full = images.length + inProgress >= MAX_IMAGES
  const earlierOk = selected ? canMove(images, selected.id, 'earlier') : false
  const laterOk = selected ? canMove(images, selected.id, 'later') : false
  const unavailable = (ok: boolean) => pending || !ok

  const move = (direction: Direction) => {
    if (!selected || unavailable(direction === 'earlier' ? earlierOk : laterOk)) return
    pendingFocus.current = { kind: 'move', id: selected.id, direction }
    void run(direction === 'earlier' ? `Moved earlier. Now ${index} of ${images.length}.` : `Moved later. Now ${index + 2} of ${images.length}.`, () => actions.move(selected.id, direction)).then((ok) => {
      if (!ok) pendingFocus.current = null
    })
  }

  return (
    <section aria-labelledby="images-heading" className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 id="images-heading" className="text-md font-semibold text-primary">Photos and videos <span className="text-sm font-normal text-tertiary tabular-nums">({images.length}/{MAX_IMAGES})</span></h2>
        <span ref={addRef}>
          <FileTrigger acceptedFileTypes={[...ACCEPTED_MEDIA_TYPES]} allowsMultiple onSelect={(list) => { if (list) uploads.add(Array.from(list)) }}>
            <Button size="sm" color="secondary" iconLeading={UploadCloud02} aria-disabled={full || undefined}>Add photos or videos</Button>
          </FileTrigger>
        </span>
      </div>

      {status === 'loading' && <div role="status" aria-label="Loading photos" className="space-y-3"><Skeleton className="aspect-square w-full" /><div className="flex gap-2"><Skeleton className="size-16" /><Skeleton className="size-16" /></div></div>}
      {status === 'error' && <ErrorState title="Could not load the photos" message={error} actions={<Button size="sm" color="secondary" onPress={onRetryLoad}>Try again</Button>} />}

      {status === 'ready' && images.length === 0 && (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-primary px-4 py-10 text-center">
          <Image01 className="size-6 text-fg-quaternary" aria-hidden="true" />
          <p className="text-sm font-semibold text-primary">No photos or videos yet</p>
          <p className="max-w-xs text-sm text-tertiary">Add them with the button above. The first photo becomes the primary photo, shown in the product list.</p>
        </div>
      )}

      {status === 'ready' && selected && (
        <>
          <figure className="space-y-2">
            <div className="flex aspect-square items-center justify-center overflow-hidden rounded-xl bg-secondary ring-1 ring-secondary ring-inset">
              {selected.kind === 'video' ? (
                // Native player on the authenticated serve URL (Range requests make seeking work). No autoplay, no poster frame: the
                // browser shows its own first frame once the metadata is loaded. The controls are the browser's (keyboard accessible).
                <video
                  key={selected.id}
                  src={selected.urls.original}
                  controls
                  preload="metadata"
                  playsInline
                  aria-label={`${title}, ${positionLabel(images, selected.id).toLowerCase()}`}
                  className="size-full bg-black object-contain"
                >
                  Your browser cannot play this video. Use Download to save it.
                </video>
              ) : selected.state === 'processing' ? (
                <div role="status" className="flex flex-col items-center gap-2 text-center text-sm text-tertiary">
                  <Image01 className="size-6 text-fg-quaternary" aria-hidden="true" />
                  <span className="font-semibold text-primary">Processing</span>
                  <span>The photo is saved. Thumbnails are being made; reload in a moment.</span>
                </div>
              ) : (
                <img
                  key={selected.id}
                  src={selected.urls['web-1600'] ?? selected.urls.original}
                  alt={`${title}, ${positionLabel(images, selected.id).toLowerCase()}${selected.isPrimary ? ', primary photo' : ''}`}
                  className="size-full object-contain"
                />
              )}
            </div>
            <figcaption className="flex flex-wrap items-center gap-2 text-sm text-tertiary">
              <span className="tabular-nums">{positionLabel(images, selected.id)}</span>
              {selected.isPrimary && <Badge size="sm" color="brand" type="pill-color" className="gap-1"><Star01 className="size-3" aria-hidden="true" />Primary</Badge>}
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{formatBytes(selected.bytes)}</span>
            </figcaption>
          </figure>

          {selected.kind === 'image' && selected.state === 'derivatives_failed' && (
            <Notice tone="warning" icon={AlertTriangle} title="Thumbnails are missing for this photo">The original is stored and shown here. The product list shows a placeholder until a thumbnail exists; retrying thumbnail creation is not available yet.</Notice>
          )}

          <ul className="grid grid-cols-4 gap-2 sm:grid-cols-5 lg:grid-cols-4 xl:grid-cols-6" aria-label="Photo and video thumbnails">
            {images.map((image, i) => (
              <li key={image.id}>
                <button
                  type="button"
                  ref={(node) => {
                    if (node) thumbs.current.set(image.id, node)
                    else thumbs.current.delete(image.id)
                  }}
                  onClick={() => setSelectedId(image.id)}
                  aria-pressed={image.id === selected.id}
                  aria-label={`${positionLabel(images, image.id)}${image.isPrimary ? ', primary' : ''}`}
                  className={cx('relative block aspect-square w-full cursor-pointer overflow-hidden rounded-lg bg-secondary outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2', image.id === selected.id ? 'ring-2 ring-brand ring-offset-2 ring-offset-bg-primary' : 'ring-1 ring-secondary ring-inset hover:ring-primary')}
                >
                  {image.kind === 'video' ? <span className="flex size-full flex-col items-center justify-center gap-0.5 text-fg-quaternary" data-testid="video-tile"><VideoRecorder className="size-5" aria-hidden="true" /><span className="text-xs font-medium text-tertiary" aria-hidden="true">Video</span></span> : image.urls['thumb-320'] ? <img src={image.urls['thumb-320']} alt="" loading="lazy" className="size-full object-cover" /> : <Image01 className="m-auto size-5 text-fg-quaternary" aria-hidden="true" />}
                  {image.isPrimary && <span className="absolute top-1 left-1 flex size-5 items-center justify-center rounded-full bg-brand-solid text-white" aria-hidden="true"><Star01 className="size-3" /></span>}
                  <span className="absolute right-1 bottom-1 rounded bg-primary/90 px-1 text-xs font-medium text-primary tabular-nums" aria-hidden="true">{i + 1}</span>
                </button>
              </li>
            ))}
          </ul>

          <div role="group" aria-label={`Actions for ${positionLabel(images, selected.id).toLowerCase()}`} className="flex flex-wrap gap-2">
            <Button size="sm" color="secondary" iconLeading={Star01} aria-disabled={pending || selected.isPrimary || selected.kind === 'video' || undefined} onPress={() => { if (!pending && !selected.isPrimary && selected.kind !== 'video') void run('Primary photo changed.', () => actions.setPrimary(selected.id)) }}>Set as primary</Button>
            <div ref={earlierRef} className="contents"><Button size="sm" color="secondary" iconLeading={ArrowLeft} aria-disabled={unavailable(earlierOk) || undefined} onPress={() => move('earlier')}>Move earlier</Button></div>
            <div ref={laterRef} className="contents"><Button size="sm" color="secondary" iconLeading={ArrowRight} aria-disabled={unavailable(laterOk) || undefined} onPress={() => move('later')}>Move later</Button></div>
            {/* A real link to the serve route with ?download=1: the server sends Content-Disposition: attachment with the generated name (task C08). `download` keeps the router from treating it as in-app navigation. */}
            <Button size="sm" color="secondary" iconLeading={Download01} href={`${selected.urls.original}?download=1`} download aria-label={`Download ${positionLabel(images, selected.id).toLowerCase()}`}>Download</Button>
            <Button size="sm" color="secondary-destructive" iconLeading={Trash01} aria-disabled={pending || undefined} onPress={() => { if (!pending) { setConfirmError(undefined); setConfirming(true) } }}>Remove…</Button>
          </div>
          <p className="text-sm text-tertiary">
            {[selected.isPrimary ? 'This is the primary photo.' : null, selected.kind === 'video' ? 'A video cannot be the primary media; the primary one is a photo.' : null, !earlierOk ? 'It is the first item, so it cannot move earlier.' : null, !laterOk ? 'It is the last item, so it cannot move later.' : null].filter(Boolean).join(' ')}
          </p>
        </>
      )}

      <div aria-live="polite" role="status" className="min-h-5 text-sm" data-testid="gallery-status">
        {message && <span className={message.tone === 'error' ? 'text-error-primary' : 'text-secondary'}>{message.text}</span>}
      </div>

      {/* Persistent live region: its text is swapped, it is never mounted with the message in it. */}
      <p role="status" aria-live="polite" className="sr-only" data-testid="upload-summary">{uploadSummary(uploads.items)}</p>

      {uploads.items.length > 0 && (
        <div className="space-y-2" aria-label="Uploads" role="group">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-primary">Uploads <span className="font-normal text-tertiary" aria-hidden="true">({uploadSummary(uploads.items)})</span></h3>
            {uploads.items.some((i) => i.state === 'done') && <Button size="sm" color="link-gray" onPress={uploads.clearDone}>Clear finished</Button>}
          </div>
          <ul className="divide-y divide-secondary rounded-lg border border-secondary">
            {uploads.items.map((item) => (
              <li key={item.key} className="space-y-1.5 px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm text-primary" title={item.name}>{item.name}</span>
                  <span className="shrink-0 text-xs text-tertiary tabular-nums">
                    {item.state === 'queued' && 'Waiting'}
                    {item.state === 'uploading' && `${Math.round(item.progress * 100)}%`}
                    {item.state === 'done' && <span className="inline-flex items-center gap-1 text-success-primary"><CheckCircle className="size-3.5" aria-hidden="true" />Added</span>}
                    {item.state === 'error' && <span className="inline-flex items-center gap-1 text-error-primary"><AlertTriangle className="size-3.5" aria-hidden="true" />Failed</span>}
                  </span>
                  {(item.state === 'done' || item.state === 'error') && (
                    <Button size="sm" color="tertiary" iconLeading={XClose} aria-label={`Dismiss ${item.name}`} onPress={() => uploads.dismiss(item.key)} />
                  )}
                </div>
                {item.state === 'uploading' && <progress className="h-1.5 w-full accent-[var(--color-brand-600)]" value={item.progress} max={1} aria-label={`Uploading ${item.name}`} aria-valuetext={`${Math.round(item.progress * 100)} percent`} />}
                {item.state === 'error' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm text-error-primary">{item.message}</p>
                    {item.retryable && <Button size="sm" color="secondary" onPress={() => uploads.retry(item.key)}>Retry</Button>}
                  </div>
                )}
                {item.warning && <p className="text-sm text-tertiary">{item.warning}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-sm text-tertiary">Photos: JPEG, PNG or WebP, up to {MAX_UPLOAD_MB} MB each. Videos: MP4, MOV or WebM, up to {MAX_VIDEO_UPLOAD_MB} MB each (no thumbnail is made; the browser plays the original). Select several at once. Up to {MAX_IMAGES} photos and videos per product.</p>

      <ConfirmDialog
        isOpen={confirming}
        onOpenChange={(open) => { if (!pending) setConfirming(open) }}
        title={selected?.kind === 'video' ? 'Remove this video?' : 'Remove this photo?'}
        confirmLabel={selected?.kind === 'video' ? 'Remove video' : 'Remove photo'}
        destructive
        isBusy={pending}
        error={confirmError}
        onConfirm={() => void confirmRemove()}
      >
        <p><strong className="font-semibold">{positionLabel(images, selected?.id ?? '')}</strong> of {title} is removed from this product{selected?.isPrimary && images.length > 1 ? ', and the next photo becomes the primary photo' : ''}.</p>
        <p>The original file stays in storage; nothing is deleted from disk.</p>
      </ConfirmDialog>
    </section>
  )
}
