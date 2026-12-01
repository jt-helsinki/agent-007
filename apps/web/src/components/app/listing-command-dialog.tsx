import { useEffect, useRef, useState } from 'react'
import { Heading } from 'react-aria-components'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { Dialog, Modal, ModalOverlay } from '@/components/application/modals/modal'
import { LISTINGS_KEY, useBatchResults, useListingsContext } from '@/hooks/use-listings'
import type { EndReasonValue } from '@/lib/listings-api'
import { COMMAND_ACTION_TEXT, COMMAND_LABEL, decisionLabel, decisionTone, errorText, intentLabel, intentTone, reasonText } from '@/lib/listing-messages'
import { newBatchId, type Target } from '@/lib/listings'
import { publicMessage } from '@/lib/messages'
import type { BatchItemDto, CommandTargetResultDto } from '@/server/listing-dto'
import type { ListingCommand } from '@marketplace/domain'
import { SelectField } from './form-fields'
import { ErrorState, Notice, Skeleton } from './states'

const END_REASON_LABEL: Record<EndReasonValue, string> = { owner_request: 'I chose to end it', sold_elsewhere: 'Sold elsewhere', out_of_stock: 'Out of stock', other: 'Another reason' }

const INTRO: Record<ListingCommand, string> = {
  publish: 'Publishing sends the approved content of each listing below to its marketplace.',
  update: 'Updating changes the live listing on the marketplace to the approved content.',
  delist: 'Delisting ends the live listing on the marketplace. Nothing is deleted here, and buyers can no longer buy the item there.',
}

type Phase =
  | { kind: 'previewing' }
  | { kind: 'preview'; results: CommandTargetResultDto[] }
  | { kind: 'preview_failed'; error: unknown }
  | { kind: 'sending'; results: CommandTargetResultDto[] }
  | { kind: 'sent'; batchId: string; preview: CommandTargetResultDto[]; sent: CommandTargetResultDto[] }

/**
 * Publish, update or delist for explicitly chosen listings: PREVIEW (per target, with the reasons for any block) -> explicit CONFIRM -> results
 * that poll the batch until every target settles. Nothing changes in the matrix until the server says so; one target failing never hides the others.
 */
export function ListingCommandDialog({ command, targets, onClose }: { command: ListingCommand; targets: Target[]; /** `sent` is true when a request was sent (the dialog showed results): the caller then clears its selection. */ onClose: (sent: boolean) => void }) {
  const { api, queryClient } = useListingsContext()
  const [phase, setPhase] = useState<Phase>({ kind: 'previewing' })
  const [reason, setReason] = useState<EndReasonValue>('owner_request')
  const [sendError, setSendError] = useState<string | undefined>()
  // After the first send attempt the reason is fixed: a retry reuses the batch id, so it must carry the SAME request (a changed reason under one id could be dropped or double-queued).
  const [attempted, setAttempted] = useState(false)
  // ONE batch id per confirm: a double press, or a retry after a network error, sends the same id, so the server finds the open intents instead of making new ones.
  const batchId = useRef<string | null>(null)
  const sending = useRef(false)
  const byId = new Map(targets.map((t) => [t.listingId, t]))
  const label = (id: string) => byId.get(id)?.label ?? 'A listing'

  useEffect(() => {
    let live = true
    setPhase({ kind: 'previewing' })
    api.preview({ command, targets: targets.map((t) => ({ listingId: t.listingId })) }).then(
      (r) => live && setPhase({ kind: 'preview', results: r.results }),
      (error) => live && setPhase({ kind: 'preview_failed', error }),
    )
    return () => { live = false }
  }, [api, command, targets])

  const verb = COMMAND_LABEL[command]
  const results = phase.kind === 'preview' || phase.kind === 'sending' ? phase.results : phase.kind === 'sent' ? phase.preview : []
  const sendable = results.filter((r) => r.decision === 'would_queue')
  const busy = phase.kind === 'sending'

  async function confirm() {
    if (phase.kind !== 'preview' || sending.current || sendable.length === 0) return
    sending.current = true
    const previewResults = phase.results
    setSendError(undefined)
    setPhase({ kind: 'sending', results: previewResults })
    batchId.current ??= newBatchId()
    setAttempted(true)
    try {
      const answer = await api.request({ command, targets: sendable.map((r) => ({ listingId: r.listingId })), ...(command === 'delist' ? { reason } : {}), batchId: batchId.current })
      void queryClient.invalidateQueries({ queryKey: LISTINGS_KEY })
      setPhase({ kind: 'sent', batchId: answer.batchId, preview: previewResults, sent: answer.results })
    } catch (error) {
      setSendError(publicMessage(error))
      setPhase({ kind: 'preview', results: previewResults })
    } finally {
      sending.current = false
    }
  }

  const blocked = results.length - sendable.length
  const close = () => {
    // Closing before the results settled (or after giving up) must not leave a cell on "queued": the matrix is read again at once.
    if (phase.kind === 'sent') void queryClient.invalidateQueries({ queryKey: LISTINGS_KEY })
    onClose(phase.kind === 'sent')
  }
  const title = `${verb} ${targets.length === 1 ? 'this listing' : `${targets.length} listings`}`
  return (
    <ModalOverlay isOpen onOpenChange={(open) => { if (!open && !busy) close() }} isDismissable={!busy} isKeyboardDismissDisabled={busy}>
      <Modal className="max-w-2xl">
        <Dialog aria-label={title}>
          <div className="space-y-4 p-6 pb-0">
            <Heading slot="title" className="text-lg font-semibold text-primary">{title}</Heading>
            <p className="text-sm text-secondary">{INTRO[command]}</p>

            {phase.kind === 'previewing' && (
              <div role="status" aria-label="Checking what would happen" className="space-y-2"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /><span className="sr-only">Checking what would happen</span></div>
            )}
            {phase.kind === 'preview_failed' && <ErrorState title="Could not check these listings" message={publicMessage(phase.error)} />}

            {(phase.kind === 'preview' || phase.kind === 'sending') && (
              <>
                <p role="status" className="text-sm font-medium text-primary">
                  {sendable.length} of {results.length} can be queued{blocked > 0 ? `, ${blocked} cannot` : ''}. Nothing is sent until you confirm.
                </p>
                <PreviewList results={results} label={label} />
                {command === 'delist' && sendable.length > 0 && (
                  <>
                    <Notice tone="warning" title="This ends the listing on the marketplace">
                      {sendable.map((r) => label(r.listingId)).join('; ')}. {COMMAND_ACTION_TEXT[sendable[0]?.action ?? 'end']?.replace(/^./, (c) => c.toUpperCase())}.
                    </Notice>
                    <SelectField label="Why are you ending it?" value={reason} aria-readonly={busy || attempted || undefined} hint={attempted ? 'The reason is fixed once you have pressed confirm, so a retry sends the same request. Cancel to choose another.' : undefined} onChange={(e) => !busy && !attempted && setReason(e.target.value as EndReasonValue)} options={(Object.keys(END_REASON_LABEL) as EndReasonValue[]).map((v) => ({ value: v, label: END_REASON_LABEL[v] }))} />
                  </>
                )}
              </>
            )}
            {phase.kind === 'sent' && <SentResults batchId={phase.batchId} preview={phase.preview} sent={phase.sent} label={label} />}
            {sendError && <p role="alert" className="text-sm text-error-primary">{sendError} Press confirm again: the same request is reused, so nothing is queued twice.</p>}

            <div className="sticky bottom-0 -mx-6 space-y-3 rounded-b-[inherit] bg-primary px-6 pt-2 pb-6">
              {phase.kind !== 'sent' && phase.kind !== 'previewing' && phase.kind !== 'preview_failed' && sendable.length === 0 && <p className="text-sm text-tertiary">Nothing can be queued, so there is nothing to confirm.</p>}
              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                <Button color="secondary" size="md" onPress={close} isDisabled={busy} autoFocus>{phase.kind === 'sent' ? 'Close' : 'Cancel'}</Button>
                {(phase.kind === 'preview' || phase.kind === 'sending') && (
                  <Button color={command === 'delist' ? 'primary-destructive' : 'primary'} size="md" onPress={() => void confirm()} isDisabled={sendable.length === 0} isLoading={busy} showTextWhileLoading>
                    {`Confirm: ${verb.toLowerCase()} ${sendable.length === 1 ? '1 listing' : `${sendable.length} listings`}`}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

function Blocks({ blocks }: { blocks: CommandTargetResultDto['blocks'] }) {
  if (blocks.length === 0) return null
  return <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-secondary">{blocks.map((b) => <li key={b.code}>{reasonText(b.code, b.fields)}</li>)}</ul>
}

function PreviewList({ results, label }: { results: CommandTargetResultDto[]; label: (id: string) => string }) {
  return (
    <ul aria-label="What would happen to each listing" className="max-h-72 divide-y divide-secondary overflow-auto rounded-lg border border-secondary">
      {results.map((r) => (
        <li key={r.listingId} className="p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 font-medium text-primary [overflow-wrap:anywhere]">{label(r.listingId)}</span>
            <Badge type="pill-color" size="sm" color={decisionTone(r.decision)}>{decisionLabel(r.decision)}</Badge>
          </div>
          <Blocks blocks={r.blocks} />
        </li>
      ))}
    </ul>
  )
}

function SentResults({ batchId, preview, sent, label }: { batchId: string; preview: CommandTargetResultDto[]; sent: CommandTargetResultDto[]; label: (id: string) => string }) {
  const { queryClient } = useListingsContext()
  const batch = useBatchResults(batchId)
  const done = batch.data?.done === true
  const invalidated = useRef(false)
  useEffect(() => {
    if (done && !invalidated.current) {
      invalidated.current = true
      void queryClient.invalidateQueries({ queryKey: LISTINGS_KEY })
    }
  }, [done, queryClient])

  const items = new Map<string, BatchItemDto>((batch.data?.items ?? []).filter((i) => i.listingId).map((i) => [i.listingId!, i]))
  const sentBy = new Map(sent.map((r) => [r.listingId, r]))
  const total = batch.data?.items.length ?? sent.filter((r) => r.decision !== 'refused').length
  const settled = (batch.data?.items ?? []).filter((i) => i.status === 'succeeded' || i.status === 'failed' || i.status === 'cancelled').length

  // The Confirm button is gone once the results show: keep focus inside the dialog, on the results.
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  return (
    <>
      <h3 ref={heading} tabIndex={-1} className="text-md font-semibold text-primary outline-hidden">Results</h3>
      <p role="status" className="text-sm font-medium text-primary">
        {done ? `Finished: ${settled} of ${total} settled.` : batch.gaveUp ? `Still waiting on ${total - settled} of ${total}. Close this and check the matrix later.` : `Waiting for the marketplaces: ${settled} of ${total} finished. This page checks again every few seconds.`}
      </p>
      {batch.status === 'error' && !batch.data && <ErrorState title="Could not read the results" message={publicMessage(batch.error)} actions={<Button size="sm" color="secondary" onPress={() => void batch.refetch()}>Try again</Button>} />}
      {batch.stale && <Notice tone="warning" role="status" title="Showing older results">The latest check failed ({publicMessage(batch.error)}).</Notice>}
      <ul aria-label="Result for each listing" className="max-h-72 divide-y divide-secondary overflow-auto rounded-lg border border-secondary">
        {preview.map((p) => {
          const item = items.get(p.listingId)
          const request = sentBy.get(p.listingId)
          return (
            <li key={p.listingId} className="p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 font-medium text-primary [overflow-wrap:anywhere]">{label(p.listingId)}</span>
                {item ? (
                  <Badge type="pill-color" size="sm" color={intentTone(item.status)}>{intentLabel(item.status)}</Badge>
                ) : request ? (
                  <Badge type="pill-color" size="sm" color={decisionTone(request.decision)}>{decisionLabel(request.decision)}</Badge>
                ) : (
                  <Badge type="pill-color" size="sm" color="gray">Not sent</Badge>
                )}
              </div>
              {item?.code && <p className="mt-1 text-xs text-secondary">{errorText(item.code)}</p>}
              {!item && request && request.decision === 'refused' && <Blocks blocks={request.blocks} />}
              {!item && !request && <Blocks blocks={p.blocks} />}
              {item?.status === 'failed' && <p className="mt-1 text-xs text-secondary">Use Retry on the listing once the cause is fixed.</p>}
            </li>
          )
        })}
      </ul>
    </>
  )
}
