import { useRef, useState, type FormEvent } from 'react'
import { Heading } from 'react-aria-components'
import { SCHEDULE_CADENCES, CADENCE_LABEL, WEEKDAY_LABEL, type MetricId } from '@marketplace/domain'
import { Dialog, Modal, ModalOverlay } from '@/components/application/modals/modal'
import { Button } from '@/components/base/buttons/button'
import { Checkbox } from '@/components/base/checkbox/checkbox'
import { Input } from '@/components/base/input/input'
import { invalidateSaved } from '@/hooks/use-saved-reports'
import { useReportsContext } from '@/hooks/use-reports'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { errorCode } from '@/lib/messages'
import { formatShort, savedReportErrorText } from '@/lib/saved-report-messages'
import {
  emptyForm, filterSummary, formFromReport, PERIOD_CHOICES, searchToScopeFields, toCreateInput, toUpdateInput, validateForm, type FormErrors, type PeriodChoice, type SaveForm,
} from '@/lib/saved-reports'
import type { ReportSearch } from '@/lib/reports'
import type { SavedReportDto } from '@/server/saved-report-dto'
import { ConfirmDialog } from './confirm-dialog'
import { SelectField } from './form-fields'
import { Notice } from './states'

type Mode = { kind: 'create'; search: ReportSearch; today: string; metricIds: readonly MetricId[] } | { kind: 'edit'; report: SavedReportDto; search: ReportSearch }

const FORMATS = [{ value: 'xlsx', label: 'Excel workbook (XLSX)' }, { value: 'csv', label: 'CSV (spreadsheet data)' }, { value: 'pdf', label: 'PDF summary' }]
const WEEKDAYS = Object.entries(WEEKDAY_LABEL).map(([value, label]) => ({ value, label }))
const DAYS = Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: i + 1 > 28 ? `${i + 1} (the last day in shorter months)` : String(i + 1) }))

/**
 * Save the report on screen, or edit a saved one: name, period (exact dates, or a relative one that is worked out again every time it runs), file format and an optional schedule.
 * The filters are the ones on screen and are listed in words so the owner sees what is being saved. Every refusal stays in the dialog next to its field or as one sentence, nothing is
 * dropped; a report changed elsewhere reloads the latest values and asks for a second look.
 */
export function SaveReportDialog({ mode, onClose, onSaved }: { mode: Mode; onClose: () => void; onSaved: (report: SavedReportDto, message: string) => void }) {
  const { saved, queryClient, timeZone } = useReportsContext()
  const zone = timeZone ?? 'Europe/Helsinki'
  const editing = mode.kind === 'edit'
  const initial = useRef<SaveForm>(mode.kind === 'edit' ? formFromReport(mode.report, zone) : emptyForm(mode.search.from ?? mode.today, mode.search.to ?? mode.today, zone))
  const [form, setForm] = useState<SaveForm>(initial.current)
  const [errors, setErrors] = useState<FormErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const sending = useRef(false)
  // The report the next save is based on: the one the editor opened, or the latest one after a conflict (so the second save carries the newest version).
  const [base, setBase] = useState<SavedReportDto | null>(mode.kind === 'edit' ? mode.report : null)
  const report = base
  const dirty = JSON.stringify(form) !== JSON.stringify(initial.current)
  const { dialog: guard } = useUnsavedGuard(dirty, { title: 'Leave without saving?', body: <p>You changed this saved report. Leaving discards the changes.</p> })

  const set = <K extends keyof SaveForm>(key: K, value: SaveForm[K]) => { if (!busy) setForm((f) => ({ ...f, [key]: value })) }
  const focusInvalid = () => requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
  const tryClose = () => { if (busy) return; if (dirty) setConfirmClose(true); else onClose() }

  const filters = mode.kind === 'create' || form.useScreenFilters ? filterSummary({ ...searchToScopeFields(mode.search), dateBasis: mode.search.basis ?? 'ordered' }) : report?.scope ? filterSummary(report.scope) : 'not readable'

  /** Puts a server refusal next to the field it is about, else in the one sentence under the form. */
  function placeRefusal(error: unknown) {
    const code = errorCode(error)
    const text = savedReportErrorText(error)
    const field: Partial<Record<string, keyof FormErrors>> = { name_taken: 'name', invalid_name: 'name', invalid_time: 'time', invalid_weekday: 'weekday', invalid_day_of_month: 'dayOfMonth', invalid_schedule_timezone: 'timezone', invalid_date: 'from', range_reversed: 'to' }
    const key = code ? field[code] : undefined
    if (key) setErrors({ [key]: text })
    else setFormError(text)
    focusInvalid()
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault()
    if (sending.current || !saved) return
    const found = validateForm(form)
    setErrors(found)
    setFormError(null)
    setConflict(false)
    if (Object.keys(found).length > 0) { focusInvalid(); return }
    sending.current = true
    setBusy(true)
    try {
      if (mode.kind === 'create') {
        const created = await saved.create(toCreateInput(form, mode.search, mode.metricIds))
        await invalidateSaved(queryClient)
        onSaved(created, `Saved “${created.name}”.`)
      } else {
        const result = await saved.update(toUpdateInput(form, base!, mode.search))
        await invalidateSaved(queryClient)
        if (result.ok) onSaved(result.report, `Saved changes to “${result.report.name}”.`)
        else {
          // Changed elsewhere: the newest values replace the form so the next save is based on them, and the owner is told.
          const fresh = formFromReport(result.latest, zone)
          initial.current = fresh
          setBase(result.latest)
          setForm(fresh)
          setConflict(true)
        }
      }
    } catch (error) {
      placeRefusal(error)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const title = editing ? 'Edit saved report' : 'Save this report'
  return (
    <>
      <ModalOverlay isOpen onOpenChange={(open) => { if (!open) tryClose() }} isDismissable={!busy} isKeyboardDismissDisabled={busy}>
        <Modal className="max-w-2xl">
          <Dialog aria-label={title}>
            <div className="space-y-4 p-6 pb-0">
              <Heading slot="title" className="text-lg font-semibold text-primary">{title}</Heading>
              <p className="text-sm text-secondary">
                {editing ? 'Change the name, period, file or schedule.' : 'Keep these filters under a name so you can open them again, prepare the file with one press, or have it prepared on a schedule.'}
                {' '}Figures are always worked out fresh when the report runs.
              </p>
              {conflict && <Notice tone="warning" role="alert" title="This saved report was changed elsewhere">The latest values are shown. Check them and save again if you still want your change.</Notice>}
              <form ref={formRef} noValidate aria-label="Saved report details" onSubmit={(e) => void submit(e)} className="space-y-4">
                <Input label="Name" name="name" autoComplete="off" value={form.name} onChange={(v) => set('name', v)} isReadOnly={busy} isRequired isInvalid={Boolean(errors.name)} hint={errors.name ?? 'For example “Monthly sales”. Up to 80 characters.'} validationBehavior="aria" />
                <div className="grid gap-4 sm:grid-cols-2">
                  <SelectField label="Period" value={form.period} onChange={(e) => set('period', e.target.value as PeriodChoice)} aria-readonly={busy || undefined} options={PERIOD_CHOICES} hint={form.period === 'fixed' ? 'The dates never move.' : 'Worked out again every time the report runs, in the report time zone.'} />
                  <SelectField label="File" value={form.format} onChange={(e) => set('format', e.target.value as SaveForm['format'])} aria-readonly={busy || undefined} options={FORMATS} />
                  {form.period === 'fixed' && (
                    <>
                      <Input label="From" type="date" value={form.from} onChange={(v) => set('from', v)} isReadOnly={busy} isRequired isInvalid={Boolean(errors.from)} hint={errors.from ?? 'First day, included'} validationBehavior="aria" />
                      <Input label="To" type="date" value={form.to} onChange={(v) => set('to', v)} isReadOnly={busy} isRequired isInvalid={Boolean(errors.to)} hint={errors.to ?? 'Last day, included'} validationBehavior="aria" />
                    </>
                  )}
                </div>
                <div className="space-y-1 rounded-lg bg-secondary p-3 text-sm">
                  <p><span className="font-semibold text-primary">Filters</span> <span className="text-secondary" data-saved-filters>{filters}</span></p>
                  {editing && <Checkbox size="md" isSelected={form.useScreenFilters} onChange={(v) => set('useScreenFilters', v)} isDisabled={busy} label="Replace the saved filters with the ones on screen" hint="Leave off to keep the saved filters." />}
                  {mode.kind === 'create' && <p className="text-xs text-tertiary">The sections of the current tab are saved with it.</p>}
                </div>
                <fieldset className="min-w-0 space-y-3 border-0 p-0">
                  <legend className="sr-only">Schedule</legend>
                  <Checkbox size="md" isSelected={form.scheduled} onChange={(v) => set('scheduled', v)} isDisabled={busy} label="Prepare this report on a schedule"
                    hint={report && report.scheduleStatus !== 'none' && report.scheduleStatus !== 'on' ? 'This schedule is paused or switched off. Saving with this on turns it on again.' : 'You get one Telegram message when each file is ready, and the file is listed here.'} />
                  {form.scheduled && (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <SelectField label="Repeats" value={form.cadence} onChange={(e) => set('cadence', e.target.value as SaveForm['cadence'])} aria-readonly={busy || undefined} options={SCHEDULE_CADENCES.map((c) => ({ value: c, label: CADENCE_LABEL[c] }))} />
                      <Input label="At" type="time" value={form.time} onChange={(v) => set('time', v)} isReadOnly={busy} isRequired isInvalid={Boolean(errors.time)} hint={errors.time ?? 'Local time in the time zone below'} validationBehavior="aria" />
                      {form.cadence === 'weekly' && <SelectField label="On" value={form.weekday} onChange={(e) => set('weekday', e.target.value)} aria-readonly={busy || undefined} options={WEEKDAYS} error={errors.weekday} />}
                      {form.cadence === 'monthly' && <SelectField label="On day" value={form.dayOfMonth} onChange={(e) => set('dayOfMonth', e.target.value)} aria-readonly={busy || undefined} options={DAYS} error={errors.dayOfMonth} />}
                      <Input label="Time zone" value={form.timezone} onChange={(v) => set('timezone', v)} isReadOnly={busy} isRequired isInvalid={Boolean(errors.timezone)} hint={errors.timezone ?? 'A name such as Europe/Helsinki. Clock changes are handled.'} validationBehavior="aria" />
                    </div>
                  )}
                </fieldset>
                {formError && <p role="alert" className="text-sm text-error-primary">{formError}</p>}
                <div className="sticky bottom-0 -mx-6 space-y-3 rounded-b-[inherit] bg-primary px-6 pt-2 pb-6">
                  <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                    <Button color="secondary" size="md" onPress={tryClose} isDisabled={busy} autoFocus>Cancel</Button>
                    <Button type="submit" color="primary" size="md" isLoading={busy} showTextWhileLoading>{editing ? 'Save changes' : `Save report (${formatShort(form.format)})`}</Button>
                  </div>
                </div>
              </form>
            </div>
          </Dialog>
        </Modal>
      </ModalOverlay>
      <ConfirmDialog isOpen={confirmClose} onOpenChange={setConfirmClose} title="Discard your changes?" confirmLabel="Discard and close" destructive onConfirm={() => { setConfirmClose(false); onClose() }}>
        <p>{editing ? 'The saved report keeps its earlier values.' : 'The report has not been saved.'}</p>
      </ConfirmDialog>
      {guard}
    </>
  )
}
