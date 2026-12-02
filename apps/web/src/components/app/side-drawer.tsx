import { XClose } from '@untitledui/icons'
import { useEffect, useRef, type ReactNode } from 'react'
import { Button as AriaButton, Dialog as AriaDialog, Heading, Modal as AriaModal, ModalOverlay as AriaModalOverlay } from 'react-aria-components'
import { cx } from '@/utils/cx'

/**
 * A right-hand drawer (modal: focus trapped, Escape and a click outside ask `onRequestClose`, which may refuse, for example while a form has unsaved input).
 * Opens with focus on the title; the caller restores focus once it has left the screen (`onExited`), because the opener may be gone after a write.
 */
export function SideDrawer({ label, title, subtitle, onRequestClose, onExited, children, isOpen = true }: {
  label: string
  title: ReactNode
  subtitle?: ReactNode
  onRequestClose: () => void
  onExited?: () => void
  children: ReactNode
  isOpen?: boolean
}) {
  return (
    <AriaModalOverlay
      isOpen={isOpen}
      onOpenChange={(open) => { if (!open) onRequestClose() }}
      isDismissable
      className={({ isEntering, isExiting }) => cx('fixed inset-0 z-50 bg-overlay/60', isEntering && 'animate-in duration-200 ease-out fade-in', isExiting && 'animate-out duration-150 ease-in fade-out')}
    >
      <AriaModal className={({ isEntering, isExiting }) => cx('fixed inset-y-0 right-0 w-full max-w-2xl overflow-y-auto bg-primary shadow-xl outline-hidden', isEntering && 'animate-in duration-200 ease-out slide-in-from-right', isExiting && 'animate-out duration-150 ease-in slide-out-to-right')}>
        <AriaDialog aria-label={label} className="flex min-h-full flex-col outline-hidden">
          {() => (
            <>
              <ExitWatcher onExited={onExited} />
              <div className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-secondary bg-primary px-4 py-3 sm:px-6">
                <div className="min-w-0">
                  <Heading slot="title" tabIndex={-1} className="text-lg font-semibold text-primary outline-hidden [overflow-wrap:anywhere]">{title}</Heading>
                  {subtitle && <div className="text-sm text-tertiary">{subtitle}</div>}
                </div>
                <AriaButton
                  aria-label="Close"
                  onPress={onRequestClose}
                  className="-mr-2 flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-fg-secondary outline-focus-ring hover:bg-primary_hover focus-visible:outline-2 focus-visible:outline-offset-2"
                >
                  <XClose className="size-5" aria-hidden="true" />
                </AriaButton>
              </div>
              <div className="flex-1 space-y-6 px-4 py-5 sm:px-6">{children}</div>
            </>
          )}
        </AriaDialog>
      </AriaModal>
    </AriaModalOverlay>
  )
}

/** Renders nothing; its cleanup runs when the drawer content unmounts, which is after the exit animation. */
function ExitWatcher({ onExited }: { onExited?: () => void }) {
  const ref = useRef(onExited)
  ref.current = onExited
  useEffect(() => () => ref.current?.(), [])
  return null
}
