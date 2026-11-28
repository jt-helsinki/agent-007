import type { ReactNode } from 'react'
import { Heading } from 'react-aria-components'
import { Button } from '@/components/base/buttons/button'
import { Dialog, Modal, ModalOverlay } from '@/components/application/modals/modal'

/**
 * Accessible confirmation for a consequential action (focus trapped, Escape and the Cancel button close it, focus returns to the trigger).
 * States the TARGET and the EFFECT in the body, and names the action on the confirm button.
 */
export function ConfirmDialog({ isOpen, onOpenChange, title, children, confirmLabel, destructive, isBusy, onConfirm, error }: {
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  title: string
  children: ReactNode
  confirmLabel: string
  destructive?: boolean
  isBusy?: boolean
  onConfirm: () => void
  error?: string
}) {
  return (
    <ModalOverlay isOpen={isOpen} onOpenChange={onOpenChange} isDismissable={!isBusy} isKeyboardDismissDisabled={isBusy}>
      <Modal className="max-w-md">
        <Dialog role="alertdialog" aria-label={title}>
          {({ close }) => (
            <div className="space-y-4 p-6">
              <Heading slot="title" className="text-lg font-semibold text-primary">
                {title}
              </Heading>
              <div className="space-y-2 text-sm text-secondary">{children}</div>
              {error && (
                <p role="alert" className="text-sm text-error-primary">
                  {error}
                </p>
              )}
              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                <Button color="secondary" size="md" onPress={close} isDisabled={isBusy}>
                  Cancel
                </Button>
                <Button color={destructive ? 'primary-destructive' : 'primary'} size="md" onPress={onConfirm} isLoading={isBusy} showTextWhileLoading>
                  {confirmLabel}
                </Button>
              </div>
            </div>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
