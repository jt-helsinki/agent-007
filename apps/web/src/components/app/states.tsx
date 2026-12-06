import { AlertCircle } from '@untitledui/icons'
import type { FC, ReactNode } from 'react'
import { cx } from '@/utils/cx'

/** Empty state that teaches the next step: what is missing, why, and the action (never just "nothing here"). */
export function EmptyState({ icon: Icon, title, children, actions, className }: { icon?: FC<{ className?: string }>; title: string; children?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <div className={cx('mx-auto flex max-w-md flex-col items-center gap-3 px-4 py-12 text-center', className)}>
      {Icon && (
        <span className="flex size-10 items-center justify-center rounded-lg bg-secondary text-fg-quaternary ring-1 ring-secondary ring-inset">
          <Icon className="size-5" aria-hidden="true" />
        </span>
      )}
      <h2 className="text-md font-semibold text-primary">{title}</h2>
      {children && <div className="text-sm text-tertiary">{children}</div>}
      {actions && <div className="mt-1 flex flex-wrap justify-center gap-3">{actions}</div>}
    </div>
  )
}

/** Inline, announced error (text uses `text-error-primary_hover`: `text-error-primary` on this surface is 4.36:1 in light mode; see test/ui/contrast.test.ts): names the problem and offers the recovery. Shows the public message only. */
export function ErrorState({ title, message, actions, className }: { title: string; message?: string; actions?: ReactNode; className?: string }) {
  return (
    <div role="alert" className={cx('flex items-start gap-3 rounded-lg border border-error_subtle bg-error-primary p-4', className)}>
      <AlertCircle className="mt-0.5 size-5 shrink-0 text-fg-error-primary" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-semibold text-error-primary_hover">{title}</p>
        {message && <p className="text-sm text-error-primary_hover">{message}</p>}
        {actions && <div className="flex flex-wrap gap-2 pt-1">{actions}</div>}
      </div>
    </div>
  )
}

/** A quiet notice (info, stale data, warnings). `tone` changes the surface; the icon and the text carry the meaning. */
export function Notice({ tone = 'info', title, children, className, icon: Icon = AlertCircle, role }: { tone?: 'info' | 'warning'; title?: string; children?: ReactNode; className?: string; icon?: FC<{ className?: string }>; role?: 'status' | 'alert' }) {
  return (
    <div role={role} className={cx('flex items-start gap-3 rounded-lg border p-3', tone === 'warning' ? 'border-secondary bg-warning-primary' : 'border-secondary bg-secondary', className)}>
      <Icon className={cx('mt-0.5 size-5 shrink-0', tone === 'warning' ? 'text-fg-warning-primary' : 'text-fg-quaternary')} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1 text-sm">
        {title && <p className="font-semibold text-primary">{title}</p>}
        {children && <div className="text-secondary">{children}</div>}
      </div>
    </div>
  )
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cx('animate-pulse rounded-md bg-tertiary motion-reduce:animate-none', className)} />
}

/** Table-shaped loading placeholder; announces "Loading" once to assistive technology. */
export function TableSkeleton({ rows = 8, label = 'Loading products' }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="divide-y divide-secondary">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 px-4 py-3">
          <Skeleton className="size-10 shrink-0" />
          <Skeleton className="h-4 w-16" />
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="hidden h-4 w-20 sm:block" />
          <Skeleton className="h-5 w-16 rounded-full" />
          <Skeleton className="h-4 w-14" />
        </div>
      ))}
    </div>
  )
}

export function PageHeader({ title, description, actions, breadcrumb, titleId }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; breadcrumb?: ReactNode; titleId?: string }) {
  return (
    <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 space-y-1">
        {breadcrumb}
        <h1 id={titleId} tabIndex={-1} data-page-title className="text-display-xs font-semibold text-primary outline-focus-ring [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-offset-4">
          {title}
        </h1>
        {description && <p className="max-w-prose text-sm text-tertiary">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-3">{actions}</div>}
    </header>
  )
}
