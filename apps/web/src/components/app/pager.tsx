import { Button } from '@/components/base/buttons/button'
import { formatCount } from '@/lib/format'

/** "Rows 1–25 of 80, page 1 of 4" with Previous and Next. The state lives in the URL; this only renders it. */
export function Pager({ page, pageSize, total, pageCount, onPage, noun = 'Rows' }: { page: number; pageSize: number; total: number; pageCount: number; onPage: (page: number) => void; noun?: string }) {
  if (total === 0) return null
  const from = (page - 1) * pageSize + 1
  const to = Math.min(page * pageSize, total)
  return (
    <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
      <p role="status" className="text-sm text-tertiary tabular-nums">
        {noun} {formatCount(from)}–{formatCount(to)} of {formatCount(total)}{pageCount > 1 ? `, page ${formatCount(page)} of ${formatCount(pageCount)}` : ''}
      </p>
      {pageCount > 1 && (
        <div className="flex gap-3" role="group" aria-label="Pagination">
          <Button size="sm" color="secondary" isDisabled={page <= 1} onPress={() => onPage(page - 1)}>Previous</Button>
          <Button size="sm" color="secondary" isDisabled={page >= pageCount} onPress={() => onPage(page + 1)}>Next</Button>
        </div>
      )}
    </div>
  )
}
