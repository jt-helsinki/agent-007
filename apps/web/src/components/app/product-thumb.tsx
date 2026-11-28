import { Image01 } from '@untitledui/icons'
import { useState } from 'react'
import { cx } from '@/utils/cx'

/** Small product photo from the authenticated thumb route; a neutral placeholder when there is no photo or the thumbnail cannot load. */
export function ProductThumb({ imageId, size = 'md', className }: { imageId: string | null; size?: 'md' | 'lg'; className?: string }) {
  const [failed, setFailed] = useState(false)
  const box = cx('shrink-0 overflow-hidden rounded-md bg-secondary ring-1 ring-secondary ring-inset', size === 'md' ? 'size-10' : 'size-16', className)
  if (!imageId || failed) {
    return (
      <span className={cx(box, 'flex items-center justify-center text-fg-quaternary')} role="img" aria-label="No photo">
        <Image01 className="size-4" aria-hidden="true" />
      </span>
    )
  }
  return <img src={`/api/images/${imageId}/thumb-320`} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} className={cx(box, 'object-cover')} />
}
