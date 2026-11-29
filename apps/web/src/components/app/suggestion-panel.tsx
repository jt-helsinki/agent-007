import { AlertTriangle, CheckCircle, Clock, Edit05, HelpCircle, PlusCircle, RefreshCw01, Stars01 } from '@untitledui/icons'
import { useEffect, useId, useRef, useState, type FC, type ReactNode } from 'react'
import type { FieldStatus, SuggestionField } from '@marketplace/domain'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { Checkbox } from '@/components/base/checkbox/checkbox'
import { formatCount, formatDateTime } from '@/lib/format'
import { errorCode, messageForCode, publicMessage } from '@/lib/messages'
import {
  AI_OFF_TEXT, EMPTY, RECORDED_TEXT, REGENERATION_TEXT, STATUS_LABEL, STATUS_TEXT, UNKNOWN, agreementLabel, attributeLines, costSentence, defaultSelection,
  describeChange, failureText, fieldLabel, formatCostMicros, formatList, isSelectable, keywordList, selectedStale,
} from '@/lib/suggestions'
import type { ApplySuggestionResultDto, RegenerationResultDto, SuggestionDto, SuggestionFieldDto, SuggestionPanelDto } from '@/server/suggestion-dto'
import { ConfirmDialog } from './confirm-dialog'
import { EmptyState, ErrorState, Notice, Skeleton } from './states'

export type ApplyRequest = { generationId: string; expectedVersion: number; fields: SuggestionField[]; confirmStale: SuggestionField[] }

type Message = { tone: 'success' | 'info' | 'error'; title: string; text: string } | null

const STATUS_ICON: Record<FieldStatus, FC<{ className?: string }>> = {
  adds: PlusCircle, replaces: RefreshCw01, stale: AlertTriangle, same: CheckCircle, unavailable: HelpCircle,
}
const STATUS_COLOR: Record<FieldStatus, 'gray' | 'success' | 'warning' | 'brand'> = {
  adds: 'brand', replaces: 'gray', stale: 'warning', same: 'success', unavailable: 'gray',
}

/**
 * The "AI suggestions" tab of the product page (task C05, docs/product-design.md 4.3). Presentational: the page passes the server data and
 * the actions. A suggestion is advisory and optional: nothing changes on the product until the owner ticks fields and confirms.
 * Fields edited after the suggestion was made are flagged and need their own agreement; the server checks that again.
 *
 * Announcing and focus are two separate jobs. ANNOUNCING is only the persistent `role="status"` region below (success and info messages;
 * errors use their own `role="alert"` outside it). FOCUS is only place-keeping: after an action removed or disabled the control that had
 * focus (or closed a dialog), focus goes to the panel heading, which is not live.
 */
export function SuggestionPanel({ status, data, error, updating = false, sku, timeZone, locale, onRetry, onOpenOverview, apply, dismiss, regenerate, withdraw, onChanged }: {
  status: 'loading' | 'error' | 'ready'
  data?: SuggestionPanelDto
  error?: string
  /** The data shown is for an older product version while the new one loads: writes are paused. */
  updating?: boolean
  sku: string
  timeZone?: string | null
  locale?: string
  onRetry: () => void
  onOpenOverview: () => void
  apply: (request: ApplyRequest) => Promise<ApplySuggestionResultDto>
  dismiss: (generationId: string) => Promise<void>
  regenerate: () => Promise<RegenerationResultDto>
  withdraw: () => Promise<void>
  /** Called after any write so the page refetches the panel (and the product). */
  onChanged: () => void
}) {
  const [message, setMessage] = useState<Message>(null)
  const [dismissOpen, setDismissOpen] = useState(false)
  const [busy, setBusy] = useState<null | 'dismiss' | 'regenerate' | 'withdraw'>(null)
  const [dismissError, setDismissError] = useState<string | undefined>()
  const [focusTick, setFocusTick] = useState(0)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const focusAfterDialog = useRef(false)

  // Place-keeping for actions that did not open a dialog: the pressed control may now be disabled or gone.
  useEffect(() => {
    if (focusTick > 0 && !focusAfterDialog.current) headingRef.current?.focus()
  }, [focusTick])

  /** `dialog`: the action was confirmed in a dialog, so focus is placed once that dialog has left the screen (`onExited`). */
  const announce = (next: Message, dialog = false) => {
    focusAfterDialog.current = dialog
    setMessage(next)
    setFocusTick((t) => t + 1)
  }
  const onDialogExited = () => {
    if (!focusAfterDialog.current) return
    focusAfterDialog.current = false
    requestAnimationFrame(() => headingRef.current?.focus())
  }

  if (status === 'loading') return <div role="status" aria-label="Loading AI suggestions" className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24 w-full" />)}</div>
  if (status === 'error' || !data) {
    return (
      <div className="space-y-4">
        <ErrorState title="Could not load AI suggestions" message={error} actions={<Button size="sm" color="secondary" onPress={onRetry}>Try again</Button>} />
        <ManualNote onOpenOverview={onOpenOverview} />
      </div>
    )
  }

  async function doRegenerate() {
    setBusy('regenerate')
    try {
      const result = await regenerate()
      announce(result.ok ? { tone: 'success', title: 'Request recorded', text: RECORDED_TEXT } : { tone: 'info', title: 'Not requested', text: REGENERATION_TEXT[result.reason] })
      onChanged()
    } catch (e) {
      announce({ tone: 'error', title: 'Could not record the request', text: publicMessage(e) })
    } finally {
      setBusy(null)
    }
  }

  async function doWithdraw() {
    setBusy('withdraw')
    try {
      await withdraw()
      announce({ tone: 'success', title: 'Request withdrawn', text: 'The recorded request was withdrawn. Nothing was changed on the product.' })
      onChanged()
    } catch (e) {
      announce({ tone: 'error', title: 'Could not withdraw the request', text: publicMessage(e) })
    } finally {
      setBusy(null)
    }
  }

  async function doDismiss(generationId: string) {
    setBusy('dismiss')
    setDismissError(undefined)
    try {
      await dismiss(generationId)
      setDismissOpen(false)
      announce({ tone: 'success', title: 'Suggestion dismissed', text: 'Nothing on the product was changed.' }, true)
      onChanged()
    } catch (e) {
      setDismissError(publicMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const s = data.suggestion
  const aiOffText = data.ai.reason === 'enabled' ? null : AI_OFF_TEXT[data.ai.reason]

  return (
    <section aria-labelledby="ai-heading" aria-busy={updating} className="space-y-6">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 id="ai-heading" ref={headingRef} tabIndex={-1} className="text-md font-semibold text-primary outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-4">AI suggestions</h2>
          <Badge type="pill-color" size="sm" color="brand" className="gap-1 whitespace-nowrap"><Stars01 className="size-3 shrink-0" aria-hidden="true" />Optional</Badge>
          {updating && <span className="text-sm text-tertiary">Updating…</span>}
        </div>
        <p className="max-w-prose text-sm text-tertiary">A suggestion is a proposal from an AI model. It is kept apart from your product until you apply fields from it. Unknown values stay unknown.</p>
      </header>

      {/* The one live region: always rendered (hidden from sight when empty), success and info only. Errors are role="alert" below. */}
      <div role="status" aria-live="polite" data-testid="suggestion-status" className={message && message.tone !== 'error' ? '' : 'sr-only'}>
        {message?.tone === 'success' && <Notice icon={CheckCircle} title={message.title}>{message.text}</Notice>}
        {message?.tone === 'info' && <Notice icon={Stars01} title={message.title}>{message.text}</Notice>}
      </div>
      {message?.tone === 'error' && <ErrorState title={message.title} message={message.text} />}

      {aiOffText && (s || data.attempt || data.dismissedAt) && <Notice icon={Stars01} title={aiOffText}>{s ? 'You can still review the suggestion below. No new one can be requested.' : 'No new suggestion can be requested. Edit the product by hand.'}</Notice>}

      {data.attempt?.status === 'pending' && (
        <Notice icon={Clock} title="A suggestion is being generated">
          Started <time dateTime={data.attempt.createdAt} className="tabular-nums">{formatDateTime(data.attempt.createdAt, locale, timeZone)}</time>. It appears here when it is ready.
        </Notice>
      )}
      {data.attempt?.status === 'failed' && (
        <ErrorState
          title={s ? 'The newer suggestion failed' : 'The suggestion could not be made'}
          message={`${failureText(data.attempt.errorCode, data.attempt.reason)} Nothing on the product was changed.${s ? ' The earlier suggestion below is still available.' : ''}`}
        />
      )}
      {data.requestedAt && (
        <Notice icon={Clock} title="A new suggestion was requested">
          <p>Requested <time dateTime={data.requestedAt} className="tabular-nums">{formatDateTime(data.requestedAt, locale, timeZone)}</time>. Nothing will run until AI generation is switched on.</p>
          <div className="pt-1"><Button size="sm" color="secondary" isLoading={busy === 'withdraw'} showTextWhileLoading onPress={() => void doWithdraw()}>Withdraw request</Button></div>
        </Notice>
      )}

      {s ? (
        <Review
          key={s.generationId}
          suggestion={s}
          productVersion={data.productVersion}
          updating={updating}
          sku={sku}
          timeZone={timeZone}
          locale={locale}
          apply={apply}
          dismissOpen={dismissOpen}
          setDismissOpen={setDismissOpen}
          dismissBusy={busy === 'dismiss'}
          dismissError={dismissError}
          onDismiss={() => void doDismiss(s.generationId)}
          announce={announce}
          onDialogExited={onDialogExited}
          onChanged={onChanged}
        />
      ) : (
        <NoSuggestion data={data} timeZone={timeZone} locale={locale} onOpenOverview={onOpenOverview} />
      )}

      <RegenerateBox data={data} hasSuggestion={Boolean(s)} busy={busy === 'regenerate'} locale={locale} onRegenerate={() => void doRegenerate()} />
      {s && <ManualNote onOpenOverview={onOpenOverview} />}
    </section>
  )
}

function ManualNote({ onOpenOverview }: { onOpenOverview: () => void }) {
  return (
    <p className="text-sm text-tertiary">
      The product stays fully editable by hand.{' '}
      <Button size="sm" color="link-color" onPress={onOpenOverview}>Open the details form</Button>
    </p>
  )
}

function NoSuggestion({ data, timeZone, locale, onOpenOverview }: { data: SuggestionPanelDto; timeZone?: string | null; locale?: string; onOpenOverview: () => void }) {
  if (data.attempt?.status === 'pending') return null
  if (data.dismissedAt) {
    return (
      <EmptyState icon={Stars01} title="Suggestion dismissed" actions={<Button size="sm" color="secondary" onPress={onOpenOverview}>Open the details form</Button>}>
        You dismissed the suggestion on <time dateTime={data.dismissedAt} className="tabular-nums">{formatDateTime(data.dismissedAt, locale, timeZone)}</time>. Nothing from it was applied.
      </EmptyState>
    )
  }
  if (data.attempt) return null // the failure notice above already says what happened
  if (!data.ai.enabled) {
    return (
      <EmptyState icon={Stars01} title={AI_OFF_TEXT[data.ai.reason === 'disabled' ? 'disabled' : 'not_configured']} actions={<Button size="sm" color="secondary" onPress={onOpenOverview}>Open the details form</Button>}>
        You do not need it: add and edit products by hand. Nothing else is required.
      </EmptyState>
    )
  }
  if (data.requestedAt) return null
  return (
    <EmptyState icon={Stars01} title="No suggestion yet" actions={<Button size="sm" color="secondary" onPress={onOpenOverview}>Open the details form</Button>}>
      A suggestion is made from the photos and the title. You can request one below, or fill in the product by hand.
    </EmptyState>
  )
}

function RegenerateBox({ data, hasSuggestion, busy, locale, onRegenerate }: { data: SuggestionPanelDto; hasSuggestion: boolean; busy: boolean; locale?: string; onRegenerate: () => void }) {
  const hintId = useId()
  const { allowed, reason } = data.regenerate
  const label = hasSuggestion || data.attempt || data.dismissedAt ? 'Request a new suggestion' : 'Request a suggestion'
  const cost = costSentence(data.regenerate, locale)
  return (
    <section aria-labelledby="regen-heading" className="space-y-2 border-t border-secondary pt-5">
      <h3 id="regen-heading" className="text-md font-semibold text-primary">New suggestion</h3>
      <p id={hintId} className="max-w-prose text-sm text-secondary">
        {REGENERATION_TEXT[reason]}
        {cost && <> {cost}</>}
      </p>
      <p className="max-w-prose text-sm text-tertiary">A new suggestion never changes your product by itself. You choose what to apply.</p>
      {reason !== 'ai_disabled' && (
        <Button size="md" color="secondary" iconLeading={RefreshCw01} isDisabled={!allowed} isLoading={busy} showTextWhileLoading aria-describedby={hintId} onPress={onRegenerate}>
          {busy ? 'Recording…' : label}
        </Button>
      )}
    </section>
  )
}

function Review({ suggestion: s, productVersion, updating, sku, timeZone, locale, apply, dismissOpen, setDismissOpen, dismissBusy, dismissError, onDismiss, announce, onDialogExited, onChanged }: {
  suggestion: SuggestionDto
  productVersion: number
  updating: boolean
  sku: string
  timeZone?: string | null
  locale?: string
  apply: (request: ApplyRequest) => Promise<ApplySuggestionResultDto>
  dismissOpen: boolean
  setDismissOpen: (open: boolean) => void
  dismissBusy: boolean
  dismissError?: string
  onDismiss: () => void
  announce: (message: Message, dialog?: boolean) => void
  onDialogExited: () => void
  onChanged: () => void
}) {
  const [selected, setSelected] = useState<SuggestionField[]>(() => defaultSelection(s.fields))
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [agreed, setAgreed] = useState<SuggestionField[]>([])
  const [applyBusy, setApplyBusy] = useState(false)
  const [applyError, setApplyError] = useState<string | undefined>()
  const statuses = useRef<Record<string, FieldStatus>>(Object.fromEntries(s.fields.map((f) => [f.field, f.status])))

  // A refetch may re-derive the field statuses (for example a field became edited-since). The owner's ticks stay, except for fields whose
  // status changed: those need a fresh decision. A dialog that is open stays open and shows the new statuses.
  useEffect(() => {
    const now: Record<string, FieldStatus> = Object.fromEntries(s.fields.map((f) => [f.field, f.status]))
    setSelected((cur) => cur.filter((field) => statuses.current[field] === now[field] && isSelectable({ status: now[field]! })))
    statuses.current = now
  }, [s.fields])

  const chosen = s.fields.filter((f) => selected.includes(f.field) && isSelectable(f))
  const stale = selectedStale(s.fields, selected)
  const allAgreed = stale.every((f) => agreed.includes(f))
  const toggle = (field: SuggestionField, on: boolean) => setSelected((cur) => (on ? [...cur, field] : cur.filter((f) => f !== field)))

  // Opening the confirm step starts with no agreement: each edited-since field must be agreed to again.
  useEffect(() => {
    if (confirmOpen) {
      setAgreed([])
      setApplyError(undefined)
    }
  }, [confirmOpen])

  async function doApply() {
    setApplyBusy(true)
    setApplyError(undefined)
    try {
      const result = await apply({ generationId: s.generationId, expectedVersion: productVersion, fields: chosen.map((f) => f.field), confirmStale: stale.filter((f) => agreed.includes(f)) })
      setConfirmOpen(false)
      if (result.ok && !result.unchanged) {
        announce({
          tone: 'success', title: 'Applied',
          text: `Updated ${formatList(result.appliedFields.map((f) => fieldLabel(f).toLowerCase()), locale)} on ${sku}.${result.editImpact.invalidatesApproval ? ' Once listings exist, this change will need a new approval.' : ''}`,
        }, true)
      } else if (result.ok) {
        announce({ tone: 'info', title: 'Nothing to apply', text: 'The selected fields already match the product.' }, true)
      } else if (result.code === 'version_conflict') {
        announce({ tone: 'error', title: 'Nothing was applied', text: `${messageForCode('version_conflict')} The suggestion was compared again. Check the fields and apply again.` }, true)
      } else {
        announce({ tone: 'error', title: 'Nothing was applied', text: `You edited ${formatList(result.fields.map((f) => fieldLabel(f).toLowerCase()), locale)} after this suggestion was made. They are marked below: tick them again and agree to replace them.` }, true)
      }
      onChanged()
    } catch (e) {
      const code = errorCode(e)
      setApplyError(code === 'suggestion_unavailable' ? messageForCode(code) : `Nothing was applied. ${publicMessage(e)}`)
    } finally {
      setApplyBusy(false)
    }
  }

  return (
    <div className="space-y-6">
      <Provenance s={s} timeZone={timeZone} locale={locale} />

      {s.verificationItems.length > 0 && (
        <Notice tone="warning" icon={AlertTriangle} title="Verification required">
          <p>The model could not confirm these from the photos. Check them yourself before you list the product. The list is advisory.</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">{s.verificationItems.map((item, i) => <li key={`${i}-${item}`}>{item}</li>)}</ul>
        </Notice>
      )}
      {s.defects.length > 0 && (
        <Notice icon={Stars01} title="Visible defects the model noticed">
          <ul className="list-disc space-y-0.5 pl-5">{s.defects.map((item, i) => <li key={`${i}-${item}`}>{item}</li>)}</ul>
          <p className="mt-1 text-tertiary">Not applied. Mention them in the description if they matter to buyers.</p>
        </Notice>
      )}

      <fieldset className="space-y-3">
        <legend className="text-md font-semibold text-primary">Compare and choose fields</legend>
        <p className="max-w-prose text-sm text-tertiary">
          Tick the fields to apply. Fields that only add to an empty field are ticked for you; replacing something you wrote is always your choice. Nothing changes until you confirm.
          The comparison uses the saved product: unsaved edits in the details form are not included.
        </p>
        <ul className="divide-y divide-secondary rounded-xl border border-secondary">
          {s.fields.map((f) => (
            <FieldRow key={f.field} f={f} applied={s.appliedFields.includes(f.field)} checked={selected.includes(f.field)} onToggle={(on) => toggle(f.field, on)} />
          ))}
        </ul>
      </fieldset>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <Button size="md" isDisabled={chosen.length === 0 || updating} onPress={() => setConfirmOpen(true)}>
          {chosen.length > 0 ? `Apply selected fields (${chosen.length})` : 'Apply selected fields'}
        </Button>
        <Button size="md" color="secondary" isDisabled={updating} onPress={() => setDismissOpen(true)}>Dismiss suggestion</Button>
        <p className="text-sm text-tertiary">{updating ? 'Updating…' : chosen.length === 0 ? 'No field is selected.' : `${chosen.length} ${chosen.length === 1 ? 'field' : 'fields'} selected.`}</p>
      </div>

      <ConfirmDialog
        isOpen={confirmOpen}
        onOpenChange={(open) => { if (!applyBusy) setConfirmOpen(open) }}
        title={`Apply ${chosen.length} ${chosen.length === 1 ? 'field' : 'fields'} to ${sku}?`}
        confirmLabel={`Apply ${chosen.length} ${chosen.length === 1 ? 'field' : 'fields'}`}
        confirmDisabled={!allAgreed || updating || chosen.length === 0}
        confirmHelp={!allAgreed ? 'Tick each box above to continue.' : updating ? 'Updating the suggestion. Wait a moment.' : undefined}
        isBusy={applyBusy}
        onConfirm={() => void doApply()}
        onExited={onDialogExited}
        error={applyError}
      >
        <p>Only these fields change. Everything else on the product stays as it is.</p>
        <ul className="space-y-2">
          {chosen.map((f) => (
            <li key={f.field} className="rounded-lg bg-secondary p-3">
              <p className="font-semibold text-primary">{fieldLabel(f.field)}</p>
              {f.status === 'stale' ? (
                <dl className="space-y-1">
                  <div><dt className="text-tertiary">Your current value</dt><dd className="text-primary"><Value field={f.field} value={f.current} /></dd></div>
                  <div><dt className="text-tertiary">{f.field === 'keywords' || f.field === 'attributes' ? 'After applying' : 'New value'}</dt><dd className="text-primary"><Value field={f.field} value={f.after} suggestion={f} /></dd></div>
                </dl>
              ) : (
                <p className="break-words text-secondary">{describeChange(f)}</p>
              )}
              {f.status === 'replaces' && <p className="text-tertiary">This replaces a value that is on the product now.</p>}
            </li>
          ))}
        </ul>
        {stale.length > 0 && (
          <div className="space-y-2 rounded-lg border border-secondary bg-warning-primary p-3">
            <p className="font-semibold text-primary">You edited {stale.length === 1 ? 'this field' : 'these fields'} after the suggestion was made</p>
            {stale.map((field) => (
              <Checkbox key={field} size="sm" isSelected={agreed.includes(field)} onChange={(on) => setAgreed((cur) => (on ? [...cur, field] : cur.filter((x) => x !== field)))} label={agreementLabel(field)} />
            ))}
          </div>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        isOpen={dismissOpen}
        onOpenChange={(open) => { if (!dismissBusy) setDismissOpen(open) }}
        title="Dismiss this suggestion?"
        confirmLabel="Dismiss suggestion"
        isBusy={dismissBusy}
        onConfirm={onDismiss}
        onExited={onDialogExited}
        error={dismissError}
      >
        <p>The suggestion is hidden. Nothing on {sku} changes. You can request a new one if the rules allow it.</p>
      </ConfirmDialog>
    </div>
  )
}

function Provenance({ s, timeZone, locale }: { s: SuggestionDto; timeZone?: string | null; locale?: string }) {
  return (
    <div className="space-y-2 text-sm">
      <p className="text-secondary"><span className="font-medium text-primary">AI suggestion</span> generated <time dateTime={s.createdAt} className="tabular-nums">{formatDateTime(s.createdAt, locale, timeZone)}</time></p>
      <details>
        <summary className="w-fit cursor-pointer rounded text-tertiary outline-focus-ring hover:text-secondary focus-visible:outline-2 focus-visible:outline-offset-2">Details</summary>
        <dl className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-[max-content_1fr]">
          <dt className="text-tertiary">Provider and model</dt>
          <dd className="break-words text-secondary">{s.provider}, {s.model}</dd>
          <dt className="text-tertiary">Prompt</dt>
          <dd className="break-words text-secondary">{s.promptVersion}</dd>
          <dt className="text-tertiary">Usage</dt>
          <dd className="text-secondary tabular-nums">
            {s.usage && (s.usage.inputTokens !== null || s.usage.outputTokens !== null)
              ? [s.usage.inputTokens !== null && `${formatCount(s.usage.inputTokens, locale)} input tokens`, s.usage.outputTokens !== null && `${formatCount(s.usage.outputTokens, locale)} output tokens`].filter(Boolean).join(', ')
              : 'Not recorded'}
          </dd>
          <dt className="text-tertiary">Cost</dt>
          <dd className="text-secondary tabular-nums">{s.cost ? formatCostMicros(s.cost.micros, s.cost.currency, locale) : 'Not recorded'}</dd>
        </dl>
      </details>
    </div>
  )
}

function FieldRow({ f, applied, checked, onToggle }: { f: SuggestionFieldDto; applied: boolean; checked: boolean; onToggle: (on: boolean) => void }) {
  const statusId = useId()
  const Icon = STATUS_ICON[f.status]
  const selectable = isSelectable(f)
  return (
    <li className="space-y-3 px-4 py-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Checkbox size="sm" isSelected={selectable && checked} isDisabled={!selectable} onChange={onToggle} aria-describedby={statusId} label={fieldLabel(f.field)} />
        <Badge type="pill-color" size="sm" color={STATUS_COLOR[f.status]} className="gap-1 whitespace-nowrap">
          <Icon className="size-3 shrink-0" aria-hidden="true" />
          {STATUS_LABEL[f.status]}
        </Badge>
        <span id={statusId} className="text-sm text-tertiary">
          {STATUS_TEXT[f.status]}
          {applied && f.status === 'same' && ' (applied from this suggestion)'}
        </span>
      </div>
      {f.status === 'stale' && (
        <p className="flex items-start gap-2 text-sm text-primary">
          <Edit05 className="mt-0.5 size-4 shrink-0 text-fg-warning-primary" aria-hidden="true" />
          <span>This field was changed after the suggestion was made. Applying it replaces your edit, and you will be asked to agree.</span>
        </p>
      )}
      <dl className="grid gap-4 text-sm md:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <dt className="font-medium text-tertiary">Current value</dt>
          <dd className="text-primary"><Value field={f.field} value={f.current} /></dd>
        </div>
        <div className="min-w-0 space-y-1">
          <dt className="font-medium text-tertiary">AI suggestion</dt>
          <dd className="text-primary">{f.suggested === null && f.unknown.length === 0 ? <span className="text-tertiary">{UNKNOWN}: the model did not provide this.</span> : <Value field={f.field} value={f.suggested} suggestion={f} />}</dd>
        </div>
      </dl>
      {f.note && (
        <p className="flex items-start gap-2 text-sm text-secondary">
          <HelpCircle className="mt-0.5 size-4 shrink-0 text-fg-quaternary" aria-hidden="true" />
          <span><span className="font-medium">Model note (advisory):</span> {f.note}</span>
        </p>
      )}
    </li>
  )
}

function Value({ field, value, suggestion }: { field: SuggestionField; value: SuggestionFieldDto['current']; suggestion?: SuggestionFieldDto }): ReactNode {
  if (field === 'keywords') {
    const words = keywordList(value)
    if (words.length === 0) return <span className="text-tertiary">{EMPTY}</span>
    return (
      <span className="break-words">
        {words.map((k, i) => (
          <span key={`${i}-${k}`}>{i > 0 && ', '}{suggestion?.added.includes(k) ? <strong className="font-semibold">{k}<span className="sr-only"> (new)</span></strong> : k}</span>
        ))}
      </span>
    )
  }
  if (field === 'attributes') {
    const lines = attributeLines(value)
    const unknown = suggestion?.unknown ?? []
    if (lines.length === 0 && unknown.length === 0) return <span className="text-tertiary">{EMPTY}</span>
    return (
      <dl className="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-3 gap-y-0.5">
        {lines.map(({ key, value: v }) => (
          <div key={key} className="contents">
            <dt className="min-w-0 break-words text-tertiary">{key}</dt>
            <dd className="min-w-0 break-words">{v}{suggestion?.added.includes(key) && <strong className="ml-2 text-xs font-semibold">New</strong>}{suggestion?.changed.includes(key) && <strong className="ml-2 text-xs font-semibold">Changes</strong>}</dd>
          </div>
        ))}
        {unknown.map((key) => (
          <div key={`u-${key}`} className="contents">
            <dt className="min-w-0 break-words text-tertiary">{key}</dt>
            <dd className="text-tertiary">{UNKNOWN} (not applied)</dd>
          </div>
        ))}
      </dl>
    )
  }
  if (typeof value !== 'string' || value.trim() === '') return <span className="text-tertiary">{EMPTY}</span>
  return <span className="whitespace-pre-wrap break-words">{value}</span>
}
