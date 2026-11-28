import { useBlocker } from '@tanstack/react-router'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { ConfirmDialog } from '@/components/app/confirm-dialog'
import { useDirtyRegistry } from './dirty-registry'

/**
 * Unsaved-changes warning (docs/product-design.md §3). While `dirty`, leaving by an in-app link, the back button or a tab switch asks first
 * (accessible dialog); closing the tab or reloading triggers the browser's own prompt. `bypass()` turns the guard off for the navigation
 * that follows a successful save. Returns the dialog to render.
 */
export function useUnsavedGuard(dirty: boolean, options: { title?: string; body?: ReactNode; confirmLabel?: string } = {}) {
  const id = useId()
  const registry = useDirtyRegistry()
  const dirtyRef = useRef(dirty)
  const bypassed = useRef(false)
  dirtyRef.current = dirty

  useEffect(() => {
    registry.set(id, dirty)
    return () => registry.set(id, false)
  }, [registry, id, dirty])

  const active = () => dirtyRef.current && !bypassed.current && !registry.isDiscarded()
  const blocker = useBlocker({ shouldBlockFn: active, enableBeforeUnload: active, withResolver: true })

  const dialog = (
    <ConfirmDialog
      isOpen={blocker.status === 'blocked'}
      onOpenChange={(open) => {
        if (!open) blocker.reset?.()
      }}
      title={options.title ?? 'Leave without saving?'}
      confirmLabel={options.confirmLabel ?? 'Discard changes and leave'}
      destructive
      onConfirm={() => blocker.proceed?.()}
    >
      {options.body ?? <p>You have unsaved changes on this page. They are lost if you leave it, switch to another tab of this product, or sign out.</p>}
    </ConfirmDialog>
  )
  return { dialog, bypass: () => void (bypassed.current = true) }
}
