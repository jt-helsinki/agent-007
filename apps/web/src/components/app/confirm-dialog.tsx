import { useEffect, useId, useRef, type ReactNode } from 'react'
import { Heading } from 'react-aria-components'
import { Button } from '@/components/base/buttons/button'
import { Dialog, Modal, ModalOverlay } from '@/components/application/modals/modal'

/**
 * Accessible confirmation for a consequential action (focus trapped, Escape and the Cancel button close it, focus returns to the trigger).
 * States the TARGET and the EFFECT in the body, and names the action on the confirm button.
 */
export function ConfirmDialog({ isOpen, onOpenChange, title, children, confirmLabel, destructive, isBusy, confirmDisabled, confirmHelp, onConfirm, onExited, error }: {
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  title: string
  children: ReactNode
  confirmLabel: string
  destructive?: boolean
  isBusy?: boolean
  /** Keeps the confirm button unavailable until the owner has agreed to every listed consequence. */
  confirmDisabled?: boolean
  /** Why the confirm button is unavailable; linked to it with aria-describedby. */
  confirmHelp?: ReactNode
  onConfirm: () => void
  /** Called once the dialog has left the screen (after its exit animation), so a caller can place focus. */
  onExited?: () => void
  error?: string
}) {
  const bodyId = useId()
  const helpId = useId()
  return (
    <ModalOverlay isOpen={isOpen} onOpenChange={onOpenChange} isDismissable={!isBusy} isKeyboardDismissDisabled={isBusy}>
      <Modal className="max-w-md">
        <Dialog role="alertdialog" aria-label={title} aria-describedby={bodyId} className="scroll-pb-36">
          {({ close }) => (
            <div className="space-y-4 p-6 pb-0">
              <ExitWatcher onExited={onExited} />
              <Heading slot="title" className="text-lg font-semibold text-primary">
                {title}
              </Heading>
              <div id={bodyId} className="space-y-2 text-sm text-secondary">{children}</div>
              {error && (
                <p role="alert" className="text-sm text-error-primary">
                  {error}
                </p>
              )}
              {/* Sticky: a long list of consequences scrolls, the choice stays in view. */}
              <div data-dialog-footer className="sticky bottom-0 -mx-6 space-y-3 rounded-b-[inherit] bg-primary px-6 pt-2 pb-6">
              {confirmHelp && <p id={helpId} className="text-sm text-tertiary">{confirmHelp}</p>}
              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                <Button color="secondary" size="md" onPress={close} isDisabled={isBusy} autoFocus>
                  Cancel
                </Button>
                <Button color={destructive ? 'primary-destructive' : 'primary'} size="md" onPress={onConfirm} isDisabled={confirmDisabled} aria-describedby={confirmHelp ? helpId : undefined} isLoading={isBusy} showTextWhileLoading>
                  {confirmLabel}
                </Button>
              </div>
              </div>
            </div>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

/** Renders nothing; its cleanup runs when the dialog content unmounts, which is after the exit animation. */
function ExitWatcher({ onExited }: { onExited?: () => void }) {
  const ref = useRef(onExited)
  ref.current = onExited
  useEffect(() => () => ref.current?.(), [])
  return null
}
