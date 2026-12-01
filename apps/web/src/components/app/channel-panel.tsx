import { AlertTriangle, CheckCircle, XClose } from '@untitledui/icons'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button as AriaButton, Dialog as AriaDialog, Heading, Modal as AriaModal, ModalOverlay as AriaModalOverlay } from 'react-aria-components'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { ConfirmDialog } from '@/components/app/confirm-dialog'
import { LISTINGS_KEY, channelKey, useChannelQuery, useListingsContext, useRevisionQuery } from '@/hooks/use-listings'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { formatDateTime, formatPrice } from '@/lib/format'
import { actionLabel, buildOverridePatch, changedDraftFields, conflictingFields, draftFromChannel, reapplyDraft, resetField, type OverrideDraft, type OverrideErrors } from '@/lib/listings'
import { CHANNEL_FIELD_LABEL, errorText, fieldLabel, issueText, overrideIssueText, reasonText } from '@/lib/listing-messages'
import { publicMessage } from '@/lib/messages'
import type { ApproveResultDto, ChannelDto, RevisionSnapshotDto, RevisionSummaryDto, UpdateOverridesResultDto, ValidationIssueDto } from '@/server/listing-dto'
import { isChannelField, type ChannelField, type MoneyJson } from '@marketplace/domain'
import { cx } from '@/utils/cx'
import { ChannelFieldEditor } from './channel-field'
import { ApprovalBadge, CellStateBadge, DriftBadge } from './listing-badges'
import { ErrorState, Notice, Skeleton } from './states'

/**
 * The channel panel of ONE listing (a side drawer: focus is trapped, Escape closes, focus returns to the control that opened it).
 * Overrides per field with provenance and "Reset to inherited", version-checked save, local checks, approval and the approved revisions.
 */
export function ChannelPanel({ listingId, label, onClose }: { listingId: string; label: string; onClose: () => void }) {
  const q = useChannelQuery(listingId)
  // The body registers a guard: closing with unsaved overrides asks first (Escape, the close button and a click outside all go through it).
  const guard = useRef<() => boolean>(() => true)
  const tryClose = () => { if (guard.current()) onClose() }
  return (
    <AriaModalOverlay isOpen onOpenChange={(open) => { if (!open) tryClose() }} isDismissable className={({ isEntering, isExiting }) => cx('fixed inset-0 z-50 bg-overlay/60', isEntering && 'animate-in duration-200 ease-out fade-in', isExiting && 'animate-out duration-150 ease-in fade-out')}>
      <AriaModal className={({ isEntering, isExiting }) => cx('fixed inset-y-0 right-0 w-full max-w-2xl overflow-y-auto bg-primary shadow-xl outline-hidden', isEntering && 'animate-in duration-200 ease-out slide-in-from-right', isExiting && 'animate-out duration-150 ease-in slide-out-to-right')}>
        <AriaDialog aria-label={`Channel settings for ${label}`} className="flex min-h-full flex-col outline-hidden">
          {q.status === 'loading' ? (
            <div className="space-y-4 p-6" role="status" aria-label="Loading channel settings"><Skeleton className="h-6 w-2/3" /><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div>
          ) : q.status === 'error' || !q.data ? (
            <div className="space-y-4 p-6">
              <ErrorState title="Could not load the channel settings" message={publicMessage(q.error)} actions={<><Button size="sm" color="secondary" onPress={() => void q.refetch()}>Try again</Button><Button size="sm" color="secondary" onPress={onClose}>Close</Button></>} />
            </div>
          ) : (
            <ChannelBody key={listingId} initial={q.data} label={label} onClose={onClose} guardRef={guard} />
          )}
        </AriaDialog>
      </AriaModal>
    </AriaModalOverlay>
  )
}

type Outcome =
  | { kind: 'saved'; changed: ChannelField[]; approval: Extract<UpdateOverridesResultDto, { ok: true }>['approval'] }
  | { kind: 'unchanged' }
  | { kind: 'reloaded'; version: number }
  | null

function ChannelBody({ initial, label, onClose, guardRef }: { initial: ChannelDto; label: string; onClose: () => void; guardRef: { current: () => boolean } }) {
  const { api, queryClient, timeZone } = useListingsContext()
  const listingId = initial.listing.id
  const live = useChannelQuery(listingId)
  const [base, setBase] = useState<ChannelDto>(initial)
  const baseDraft = useMemo(() => draftFromChannel(base), [base])
  const [draft, setDraft] = useState<OverrideDraft>(() => draftFromChannel(initial))
  const [errors, setErrors] = useState<OverrideErrors>({})
  const [formError, setFormError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<Outcome>(null)
  const [conflict, setConflict] = useState<{ latest: ChannelDto; fields: ChannelField[] } | null>(null)
  const [confirmClose, setConfirmClose] = useState(false)
  const [approveOutcome, setApproveOutcome] = useState<{ result: ApproveResultDto; refreshFailed?: boolean } | { error: string } | { checked: true } | null>(null)
  const [approving, setApproving] = useState(false)
  const [validating, setValidating] = useState(false)
  const [openRevision, setOpenRevision] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const conflictHeading = useRef<HTMLHeadingElement>(null)
  // Saving, checking and approving each rewrite what the panel shows from a server answer: only ONE may run at a time, or a slow one would put stale values back.
  const working = busy || approving || validating

  const changed = useMemo(() => changedDraftFields(baseDraft, draft), [baseDraft, draft])
  const dirty = changed.length > 0
  const { dialog: guard } = useUnsavedGuard(dirty, { title: 'Leave without saving the overrides?', confirmLabel: 'Discard overrides and leave' })

  guardRef.current = () => {
    if (!dirty) return true
    setConfirmClose(true)
    return false
  }

  // A version conflict appears above the form, possibly out of view: bring it into view and move focus to it (the `alert` announces it).
  useEffect(() => {
    if (!conflict) return
    conflictHeading.current?.scrollIntoView?.({ block: 'center' })
    conflictHeading.current?.focus()
  }, [conflict])

  // The server moved on while nothing was edited: show it. With edits in progress, the conflict is found (and never overwritten) at save.
  const latest = live.data
  useEffect(() => {
    if (latest && latest.listing.version > base.listing.version && !dirty && !working) {
      setBase(latest)
      setDraft(draftFromChannel(latest))
    }
  }, [latest, base.listing.version, dirty, working])
  const movedOn = latest && latest.listing.version !== base.listing.version && dirty

  const cell = base.cell
  const refreshOthers = () => void queryClient.invalidateQueries({ queryKey: LISTINGS_KEY, predicate: (query) => query.queryKey[1] !== 'channel' })
  const adopt = (channel: ChannelDto, keepDraft?: OverrideDraft) => {
    queryClient.setQueryData(channelKey(listingId), channel)
    setBase(channel)
    setDraft(keepDraft ?? draftFromChannel(channel))
  }

  async function save(event?: { preventDefault: () => void }) {
    event?.preventDefault()
    if (working || !dirty || conflict) return
    setFormError(undefined)
    setOutcome(null)
    const built = buildOverridePatch(baseDraft, draft)
    if (!built.ok) {
      setErrors(built.errors)
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
      return
    }
    setErrors({})
    setBusy(true)
    try {
      const result = await api.updateOverrides({ listingId, expectedVersion: base.listing.version, patch: built.patch })
      if (result.ok) {
        adopt(result.channel)
        setConflict(null)
        setOutcome(result.unchanged ? { kind: 'unchanged' } : { kind: 'saved', changed: result.changedFields, approval: result.approval })
        setApproveOutcome(null)
        refreshOthers()
      } else if (result.code === 'invalid_override') {
        const next: OverrideErrors = {}
        let unplaced = false
        for (const issue of result.issues) {
          if (isChannelField(issue.field)) next[issue.field] ??= overrideIssueText(issue.code)
          else unplaced = true
        }
        setErrors(next)
        if (unplaced) setFormError('Some of the values were not accepted. Nothing was saved.')
        requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
      } else {
        const theirs = draftFromChannel(result.latest)
        const fields = conflictingFields(baseDraft, draft, theirs)
        queryClient.setQueryData(channelKey(listingId), result.latest)
        if (fields.length === 0) {
          // Another edit, a command or an observation moved the version but none of MY fields clash: reload, keep my edits, and ask for a deliberate second save.
          adopt(result.latest, reapplyDraft(baseDraft, draft, theirs))
          setOutcome({ kind: 'reloaded', version: result.latest.listing.version })
        } else setConflict({ latest: result.latest, fields })
      }
    } catch (error) {
      setFormError(publicMessage(error))
    } finally {
      setBusy(false)
    }
  }

  function resolveConflict(keepMine: boolean) {
    if (!conflict) return
    const theirs = draftFromChannel(conflict.latest)
    adopt(conflict.latest, keepMine ? reapplyDraft(baseDraft, draft, theirs) : theirs)
    setConflict(null)
    setOutcome({ kind: 'reloaded', version: conflict.latest.listing.version })
  }

  async function validate() {
    if (working) return
    setValidating(true)
    setFormError(undefined)
    try {
      const { items } = await api.validate([listingId])
      const next = items.find((c) => c.listingId === listingId)
      if (next) {
        // Functional updates: only the cell changes, on top of whatever the panel holds NOW.
        queryClient.setQueryData<ChannelDto>(channelKey(listingId), (old) => (old ? { ...old, cell: next } : old))
        setBase((b) => ({ ...b, cell: next }))
        setApproveOutcome({ checked: true })
        refreshOthers()
      }
    } catch (error) {
      setFormError(publicMessage(error))
    } finally {
      setValidating(false)
    }
  }

  async function approve() {
    if (working) return
    setApproving(true)
    setApproveOutcome(null)
    let result: ApproveResultDto | undefined
    try {
      const { results } = await api.approve([{ listingId, expectedPayloadHash: cell.approval.currentPayloadHash }])
      result = results.find((r) => r.listingId === listingId) ?? results[0]
      if (!result) throw new Error('internal_error')
    } catch (error) {
      setApproveOutcome({ error: publicMessage(error) })
      setApproving(false)
      return
    }
    // The approval HAPPENED (or was refused) whatever comes next: show that first, then refresh in its own step.
    setApproveOutcome({ result })
    try {
      adopt(await api.channel(listingId))
    } catch {
      setApproveOutcome({ result, refreshFailed: true })
      void queryClient.invalidateQueries({ queryKey: channelKey(listingId) })
    } finally {
      refreshOthers()
      setApproving(false)
    }
  }

  const approveAction = cell.actions.find((a) => a.action === 'approve')
  const approveReasons = dirty ? ['Save or discard your override edits first: approval covers the saved values only.'] : (approveAction?.allowed ? [] : (approveAction?.reasons ?? []).map((r) => reasonText(r, approveAction?.fields)))
  const staleWarning = cell.approval.status === 'valid' && dirty

  return (
    <>
      {guard}
      <ConfirmDialog isOpen={confirmClose} onOpenChange={setConfirmClose} title="Discard the unsaved overrides?" confirmLabel="Discard and close" destructive onConfirm={() => { setConfirmClose(false); onClose() }}>
        <p>You changed {changed.map((f) => CHANNEL_FIELD_LABEL[f].toLowerCase()).join(', ')} on {label} and have not saved. Closing the panel loses those changes.</p>
      </ConfirmDialog>

      <header className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-secondary bg-primary px-6 py-4">
        <div className="min-w-0 space-y-2">
          <Heading slot="title" className="text-lg font-semibold text-primary [overflow-wrap:anywhere]">Channel settings</Heading>
          <p className="text-sm text-secondary [overflow-wrap:anywhere]">{label}</p>
          <div className="flex flex-wrap items-center gap-2">
            <CellStateBadge state={cell.state} />
            <ApprovalBadge status={cell.approval.status} />
            {cell.drift && <DriftBadge />}
            <span className="text-xs text-tertiary tabular-nums">Version {base.listing.version}</span>
          </div>
          {cell.lastError && <p className="text-xs text-error-primary">{errorText(cell.lastError)}</p>}
        </div>
        <AriaButton aria-label="Close channel settings" onPress={() => { if (guardRef.current()) onClose() }} className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-fg-secondary outline-focus-ring hover:bg-primary_hover focus-visible:outline-2 focus-visible:outline-offset-2">
          <XClose className="size-5" aria-hidden="true" />
        </AriaButton>
      </header>

      <div className="space-y-8 p-6">
        {live.stale && <Notice tone="warning" role="status" title="Showing older values">The latest refresh failed ({publicMessage(live.error)}).</Notice>}
        {movedOn && <Notice tone="warning" role="status" title="This listing changed elsewhere">It is now at version {latest.listing.version}. You are editing version {base.listing.version}; saving checks for clashes and never overwrites silently.</Notice>}

        {conflict && (
          <section aria-labelledby="channel-conflict" className="space-y-3 rounded-xl border border-secondary bg-warning-primary p-4">
            <p role="alert" className="sr-only">Not saved. This listing changed since you opened it.</p>
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 size-5 shrink-0 text-fg-warning-primary" aria-hidden="true" />
              <div className="space-y-1">
                <h3 id="channel-conflict" ref={conflictHeading} tabIndex={-1} className="text-md font-semibold text-primary outline-hidden">This listing changed since you opened it</h3>
                <p className="text-sm text-secondary">Your overrides were not saved. The latest version is {conflict.latest.listing.version}. These fields differ from yours:</p>
              </div>
            </div>
            <ul className="space-y-2 text-sm">
              {conflict.fields.map((f) => {
                const theirs = draftFromChannel(conflict.latest)
                return (
                  <li key={f} className="rounded-lg border border-secondary bg-primary p-3">
                    <p className="font-medium text-primary">{CHANNEL_FIELD_LABEL[f]}</p>
                    <p className="text-secondary [overflow-wrap:anywhere]"><span className="text-tertiary">Yours: </span>{draft[f].trim() || 'inherited'}</p>
                    <p className="text-secondary [overflow-wrap:anywhere]"><span className="text-tertiary">Latest: </span>{theirs[f].trim() || 'inherited'}</p>
                  </li>
                )
              })}
            </ul>
            <div className="flex flex-wrap gap-3">
              <Button size="sm" color="secondary" onPress={() => resolveConflict(true)}>Reload and reapply my changes</Button>
              <Button size="sm" color="secondary" onPress={() => resolveConflict(false)}>Reload and discard my changes</Button>
            </div>
            <p className="text-xs text-secondary">Reapplying puts your values on top of the latest version. You still press Save afterwards.</p>
          </section>
        )}

        <div aria-live="polite" className="empty:hidden">
          {outcome?.kind === 'saved' && (
            <Notice tone={outcome.approval?.invalidatesApproval ? 'warning' : 'info'} icon={outcome.approval?.invalidatesApproval ? AlertTriangle : CheckCircle} title="Overrides saved">
              {outcome.changed.length > 0 ? `Changed: ${outcome.changed.map((f) => CHANNEL_FIELD_LABEL[f].toLowerCase()).join(', ')}. ` : ''}
              {outcome.approval?.invalidatesApproval
                ? 'The approved revision is now out of date. Approve again before you publish or update.'
                : outcome.approval && outcome.approval.after === 'valid' ? 'The approval is still valid.' : ''}
            </Notice>
          )}
          {outcome?.kind === 'unchanged' && <Notice title="Nothing to save">The saved overrides already have these values.</Notice>}
          {outcome?.kind === 'reloaded' && <Notice tone="warning" title="Reloaded the latest version">This listing is now at version {outcome.version}. Your edits are kept on top of it; review them and press Save.</Notice>}
        </div>

        <form ref={formRef} onSubmit={(e) => void save(e)} className="space-y-4" aria-label="Channel overrides" noValidate>
          <div>
            <h3 className="text-md font-semibold text-primary">Overrides for this account</h3>
            <p className="text-sm text-tertiary">Each field uses the product's value until you override it here. Reset returns a field to the shared value.</p>
          </div>
          {staleWarning && <Notice tone="warning" title="This listing has an approved revision">Saving overrides can make that approval out of date. Publishing or updating then needs a new approval.</Notice>}
          {base.fields.map((f) => (
            <ChannelFieldEditor
              key={f.field}
              field={f}
              draft={draft}
              base={baseDraft}
              error={errors[f.field]}
              readOnly={working}
              shippingProfiles={base.shippingProfiles}
              onChange={(value) => { setOutcome(null); setErrors((e) => ({ ...e, [f.field]: undefined })); setDraft((d) => ({ ...d, [f.field]: value })) }}
              onChangeCurrency={(currency) => setDraft((d) => ({ ...d, priceCurrency: currency }))}
              onReset={() => { setErrors((e) => ({ ...e, [f.field]: undefined })); setDraft((d) => resetField(d, f.field)) }}
            />
          ))}
          {base.otherOverrideKeys.length > 0 && (
            <p className="text-sm text-secondary">Other overrides are kept as they are and cannot be edited here: {base.otherOverrideKeys.map((k) => fieldLabel(k).toLowerCase()).join(', ')}.</p>
          )}
          {formError && <p role="alert" className="text-sm text-error-primary">{formError}</p>}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" size="md" isLoading={busy} showTextWhileLoading isDisabled={!dirty || Boolean(conflict) || (working && !busy)}>Save overrides</Button>
            <Button size="md" color="secondary" isDisabled={!dirty || working} onPress={() => { setDraft(baseDraft); setErrors({}) }}>Discard changes</Button>
            {conflict ? <span className="text-sm text-secondary">Resolve the conflict above first.</span> : !dirty ? <span className="text-sm text-tertiary">No unsaved changes.</span> : <span role="status" className="text-sm text-secondary">Unsaved: {changed.map((f) => CHANNEL_FIELD_LABEL[f].toLowerCase()).join(', ')}.</span>}
          </div>
        </form>

        <section aria-labelledby="channel-checks" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 id="channel-checks" className="text-md font-semibold text-primary">Checks</h3>
            <Button size="sm" color="secondary" isLoading={validating} showTextWhileLoading isDisabled={working && !validating} onPress={() => void validate()}>Run checks again</Button>
          </div>
          <p role="status" className="text-sm text-secondary">
            {cell.validation.ok ? 'No errors found.' : `${cell.validation.errorCount} ${cell.validation.errorCount === 1 ? 'error' : 'errors'}.`}
            {cell.validation.warningCount > 0 ? ` ${cell.validation.warningCount} ${cell.validation.warningCount === 1 ? 'warning' : 'warnings'}.` : ''}
            {!cell.validation.approvable ? ' The content cannot be approved yet.' : ''}
            {approveOutcome && 'checked' in approveOutcome ? ' Checks refreshed.' : ''}
          </p>
          <IssueList issues={cell.validation.issues} />
          <p className="text-xs text-tertiary">These checks use what is already known locally. The marketplace may find more when you publish.</p>
        </section>

        <section aria-labelledby="channel-approval" className="space-y-3">
          <h3 id="channel-approval" className="text-md font-semibold text-primary">Approval and actions</h3>
          <p className="text-sm text-secondary">
            {cell.approval.status === 'valid' ? `Revision ${cell.approval.revisionNumber} is approved and matches the current content.`
              : cell.approval.status === 'stale' ? `Revision ${cell.approval.revisionNumber} was approved, but the content or the overrides changed after it.`
              : 'No revision is approved yet.'}
            {' '}Approving records the saved values shown above as an immutable revision. It does not publish.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="md" isLoading={approving} showTextWhileLoading isDisabled={approveReasons.length > 0 || (working && !approving)} aria-describedby={approveReasons.length > 0 ? 'approve-why' : undefined} onPress={() => void approve()}>Approve current content</Button>
          </div>
          {approveReasons.length > 0 && <ul id="approve-why" className="list-disc space-y-0.5 pl-5 text-sm text-secondary">{approveReasons.map((r) => <li key={r}>{r}</li>)}</ul>}
          <div aria-live="polite" className="empty:hidden">{approveOutcome && !('checked' in approveOutcome) && <ApproveOutcome outcome={approveOutcome} />}</div>
          <ul aria-label="Every action and why it is not available" className="divide-y divide-secondary rounded-lg border border-secondary text-sm">
            {cell.actions.map((a) => (
              <li key={a.action} className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:justify-between sm:gap-4">
                <span className="font-medium text-primary">{actionLabel(a.action)}{a.command ? ` (${a.command})` : ''}</span>
                <span className="text-secondary sm:text-right">{a.allowed ? 'Available' : a.reasons.length > 0 ? a.reasons.map((r) => reasonText(r, a.fields)).join(' ') : 'Not available'}</span>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="channel-revisions" className="space-y-3">
          <h3 id="channel-revisions" className="text-md font-semibold text-primary">Approved revisions</h3>
          {base.revisions.length === 0 ? <p className="text-sm text-secondary">No revision has been approved for this listing.</p> : (
            <ul className="divide-y divide-secondary rounded-lg border border-secondary">
              {base.revisions.map((r) => (
                <RevisionRow key={r.id} revision={r} timeZone={timeZone} open={openRevision === r.id} onToggle={() => setOpenRevision((cur) => (cur === r.id ? null : r.id))} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  )
}

function IssueList({ issues }: { issues: ValidationIssueDto[] }) {
  if (issues.length === 0) return null
  return (
    <ul aria-label="Check results" className="space-y-2">
      {issues.map((i, n) => (
        <li key={`${i.code}-${i.field}-${n}`} className="flex flex-wrap items-start gap-2 rounded-lg border border-secondary p-3 text-sm">
          <Badge type="pill-color" size="sm" color={i.severity === 'error' ? 'error' : 'warning'} className="gap-1 whitespace-nowrap">
            <AlertTriangle className="size-3" aria-hidden="true" />{i.severity === 'error' ? 'Error' : 'Warning'}
          </Badge>
          <div className="min-w-0 flex-1">
            <p className="text-primary">{issueText(i)}</p>
            <p className="text-xs text-tertiary">{i.phase === 'content' ? 'Blocks approval' : 'Blocks publishing, not approval'}{i.field ? `. Field: ${fieldLabel(i.field).toLowerCase()}` : ''}</p>
          </div>
        </li>
      ))}
    </ul>
  )
}

function ApproveOutcome({ outcome }: { outcome: { result: ApproveResultDto; refreshFailed?: boolean } | { error: string } }) {
  if ('error' in outcome) return <p role="alert" className="text-sm text-error-primary">{outcome.error}</p>
  const r = outcome.result
  if (outcome.refreshFailed && (r.decision === 'approved' || r.decision === 'unchanged')) {
    return <Notice tone="warning" role="alert" title="Approved. The panel could not refresh">Revision {r.revisionNumber} is approved, but the values on this panel may be out of date. They are being loaded again; close and reopen the panel if they do not change.</Notice>
  }
  if (r.decision === 'approved') return <Notice icon={CheckCircle} title={`Revision ${r.revisionNumber} approved`}>You can publish or update this listing now.</Notice>
  if (r.decision === 'unchanged') return <Notice title="Already approved">This content is already approved as revision {r.revisionNumber}. Nothing was written.</Notice>
  if (r.code === 'payload_changed') return <Notice tone="warning" role="alert" title="The content changed while you were reviewing">Nothing was approved. The panel shows the new values: review them and approve again.</Notice>
  if (r.code === 'validation_failed') return (
    <div className="space-y-2"><Notice tone="warning" role="alert" title="Not approved: the content has errors" /><IssueList issues={r.issues} /></div>
  )
  return <Notice tone="warning" role="alert" title="Not approved">{reasonText(r.code ?? '')}</Notice>
}

const REVISION_STATUS: Record<RevisionSummaryDto['status'], { label: string; color: 'gray' | 'success' | 'warning' }> = {
  valid: { label: 'Approved, current', color: 'success' }, stale: { label: 'Approved, out of date', color: 'warning' }, superseded: { label: 'Replaced by a newer revision', color: 'gray' }, not_approved: { label: 'Not approved', color: 'gray' },
}

function RevisionRow({ revision, open, onToggle, timeZone }: { revision: RevisionSummaryDto; open: boolean; onToggle: () => void; timeZone?: string | null }) {
  const s = Object.hasOwn(REVISION_STATUS, revision.status) ? REVISION_STATUS[revision.status] : { label: 'Status not confirmed', color: 'warning' as const }
  return (
    <li className="space-y-2 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <p className="font-medium text-primary">Revision {revision.revisionNumber}{revision.isPublished ? ', published' : ''}</p>
          <p className="text-xs text-tertiary tabular-nums">
            Product version {revision.productVersion}{revision.approvedAt ? <>, approved <time dateTime={revision.approvedAt}>{formatDateTime(revision.approvedAt, undefined, timeZone)}</time></> : ''}
            {revision.validation ? `, ${revision.validation.errorCount} errors, ${revision.validation.warningCount} warnings at approval` : ', no checks recorded'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge type="pill-color" size="sm" color={s.color}>{s.label}</Badge>
          <Button size="sm" color="secondary" aria-expanded={open} aria-label={`${open ? 'Hide' : 'View'} revision ${revision.revisionNumber} as approved`} onPress={onToggle}>{open ? 'Hide' : 'View'}</Button>
        </div>
      </div>
      {open && <Snapshot revisionId={revision.id} />}
    </li>
  )
}

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const show = (v: unknown): string => (v === null || v === undefined || v === '' ? 'None' : typeof v === 'string' ? v : Array.isArray(v) ? (v.length ? v.join(', ') : 'None') : JSON.stringify(v))

function Snapshot({ revisionId }: { revisionId: string }) {
  const q = useRevisionQuery(revisionId)
  if (q.status === 'loading') return <div role="status" aria-label="Loading the revision"><Skeleton className="h-20 w-full" /></div>
  if (q.status === 'error' || !q.data) return <ErrorState title="Could not load this revision" message={publicMessage(q.error)} actions={<Button size="sm" color="secondary" onPress={() => void q.refetch()}>Try again</Button>} />
  return <SnapshotView snapshot={q.data} />
}

function SnapshotView({ snapshot }: { snapshot: RevisionSnapshotDto }) {
  const p = asRecord(snapshot.payload)
  const v = asRecord(snapshot.validationSnapshot)
  const price = asRecord(p.price)
  const images = Array.isArray(p.images) ? p.images.length : null
  const issues = (Array.isArray(v.issues) ? v.issues : []).map((i) => asRecord(i)) as unknown as ValidationIssueDto[]
  return (
    <div className="space-y-3 rounded-lg bg-secondary p-3">
      <p className="text-xs text-secondary">Exactly as approved. Later edits do not change this record.</p>
      <dl className="grid gap-x-3 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
        {(['title', 'description', 'category', 'condition', 'keywords', 'attributes'] as const).map((k) => (
          <div key={k} className="contents"><dt className="text-tertiary">{CHANNEL_FIELD_LABEL[k]}</dt><dd className="whitespace-pre-wrap text-primary [overflow-wrap:anywhere]">{show(p[k])}</dd></div>
        ))}
        <dt className="text-tertiary">Price</dt>
        <dd className="text-primary">{typeof price.minor === 'string' && typeof price.currency === 'string' ? formatPrice({ minor: price.minor, currency: price.currency } as MoneyJson) : 'None'}</dd>
        {images !== null && (<><dt className="text-tertiary">Photos</dt><dd className="text-primary">{images}</dd></>)}
        <dt className="text-tertiary">Overrides</dt>
        <dd className="text-primary [overflow-wrap:anywhere]">{Object.keys(asRecord(p.overrides)).length === 0 ? 'None' : Object.keys(asRecord(p.overrides)).map((k) => fieldLabel(k).toLowerCase()).join(', ')}</dd>
      </dl>
      {snapshot.validationSnapshot === null ? (
        <p className="text-xs text-secondary">No checks were recorded for this revision (it was approved before checks were stored).</p>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-secondary">Checks at approval: {v.errorCount as number} errors, {v.warningCount as number} warnings.</p>
          <IssueList issues={issues} />
        </div>
      )}
      <details className="text-xs text-secondary"><summary className="cursor-pointer font-medium">Raw approved payload</summary><pre className="mt-2 max-h-64 overflow-auto rounded bg-primary p-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{JSON.stringify(snapshot.payload, null, 2)}</pre></details>
    </div>
  )
}
