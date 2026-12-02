import { FilterLines } from '@untitledui/icons'
import { useEffect, useId, useState, type FormEvent } from 'react'
import { CURRENCY_EXPONENTS, localDateNumber } from '@marketplace/domain'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { atLeast, useBreakpoint, type Breakpoint } from '@/hooks/use-breakpoint'
import { DATE_BASIS_TEXT, GROUP_TEXT } from '@/lib/report-messages'
import type { ReportAccountChoice } from '@/lib/reports-api'
import { effectivePeriod, matchingPreset, PERIOD_PRESETS, presetRange, reportFilterCount, type PresetId, type ReportSearch } from '@/lib/reports'
import { SelectField } from './form-fields'
import { Notice } from './states'

const CURRENCY_OPTIONS = [{ value: '', label: 'All currencies (each on its own)' }, ...Object.keys(CURRENCY_EXPONENTS).map((c) => ({ value: c, label: c }))]
const MANUAL = 'manual'

type Draft = { preset: PresetId | ''; from: string; to: string; basis: string; cur: string; acct: string; group: string; cat: string }
const draftOf = (search: ReportSearch, today: string): Draft => {
  const p = effectivePeriod(search, today)
  return { preset: matchingPreset(p.from, p.to, today), from: p.from, to: p.to, basis: search.basis ?? 'ordered', cur: search.cur ?? '', acct: search.acct ?? '', group: search.group ?? 'none', cat: search.cat ?? '' }
}

/**
 * The report filters. Edits stay in a draft until "Run report" (a report is a heavier read than a list, and a half-typed date is not a period). The applied filters live in the
 * URL. A start date after the end date is refused here with a sentence instead of being sent; the server checks everything again.
 */
export function ReportsToolbar({ search, today, accounts, onApply, onReset, onRetryAccounts, breakpoint }: {
  search: ReportSearch
  today: string
  accounts: { status: 'loading' | 'error' | 'ready'; data: ReportAccountChoice[] | undefined; error: unknown }
  onApply: (next: ReportSearch) => void
  onReset: () => void
  onRetryAccounts: () => void
  breakpoint?: Breakpoint
}) {
  const measured = useBreakpoint()
  const narrow = !atLeast(breakpoint ?? measured, 'sm')
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const signature = JSON.stringify([search.from, search.to, search.basis, search.cur, search.acct, search.group, search.cat, today])
  const [draft, setDraft] = useState<Draft>(() => draftOf(search, today))
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { setDraft(draftOf(search, today)); setError(null) }, [signature]) // eslint-disable-line react-hooks/exhaustive-deps
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }))

  const real = (accounts.data ?? []).filter((a) => a.providerKey !== MANUAL)
  const accountOptions = [{ value: '', label: 'All accounts' }, ...real.map((a) => ({ value: a.id, label: a.label }))]
  if (draft.acct && !real.some((a) => a.id === draft.acct)) accountOptions.push({ value: draft.acct, label: 'An account that is no longer listed' })

  function submit(event: FormEvent) {
    event.preventDefault()
    const a = localDateNumber(draft.from)
    const b = localDateNumber(draft.to)
    if (a === null || b === null) return setError('Enter both dates as real calendar dates.')
    if (b < a) return setError('The start date is after the end date. Swap them or choose another period.')
    setError(null)
    onApply({ ...search, from: draft.from, to: draft.to, basis: draft.basis as ReportSearch['basis'], cur: draft.cur || undefined, acct: draft.acct || undefined, group: draft.group as ReportSearch['group'], cat: draft.cat.trim() || undefined })
  }

  const fields = (
    <div id={panelId} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <SelectField label="Period" value={draft.preset} onChange={(e) => {
        const id = e.target.value as PresetId | ''
        if (id) { const r = presetRange(id, today); set({ preset: id, from: r.from, to: r.to }) } else set({ preset: '' })
      }} options={[{ value: '', label: 'Custom dates' }, ...PERIOD_PRESETS.map((p) => ({ value: p.id, label: p.label }))]} />
      <Input label="From" type="date" value={draft.from} onChange={(v) => set({ from: v, preset: '' })} hint="First day, included" />
      <Input label="To" type="date" value={draft.to} onChange={(v) => set({ to: v, preset: '' })} hint="Last day, included" />
      <SelectField label="Date basis" value={draft.basis} onChange={(e) => set({ basis: e.target.value })} options={Object.entries(DATE_BASIS_TEXT).map(([value, label]) => ({ value, label }))} hint="Which date puts a sale in the period" />
      <SelectField label="Currency" value={draft.cur} onChange={(e) => set({ cur: e.target.value })} options={CURRENCY_OPTIONS} />
      <SelectField label="Account" value={draft.acct} onChange={(e) => set({ acct: e.target.value })} options={accountOptions} disabled={accounts.status === 'loading'} />
      <SelectField label="Group sales" value={draft.group} onChange={(e) => set({ group: e.target.value })} options={Object.entries(GROUP_TEXT).map(([value, label]) => ({ value, label }))} />
      <Input label="Category" value={draft.cat} onChange={(v) => set({ cat: v })} placeholder="Any category" hint="Stock and sell-through only" />
    </div>
  )
  const count = reportFilterCount(search)
  return (
    <form aria-label="Report filters" onSubmit={submit} noValidate className="space-y-3 rounded-xl border border-secondary p-4">
      {narrow ? (
        <Button size="md" color="secondary" iconLeading={FilterLines} aria-expanded={open} aria-controls={open ? panelId : undefined} onPress={() => setOpen((o) => !o)}>
          {count > 0 ? `Filters (${count} active)` : 'Filters'}
        </Button>
      ) : null}
      {(!narrow || open) && fields}
      {accounts.status === 'error' && (
        <Notice tone="warning" role="alert" title="The account list could not be loaded">
          You can still run the report for all accounts. <Button size="sm" color="link-color" className="min-h-6" onPress={onRetryAccounts}>Try again</Button>
        </Notice>
      )}
      {error && <p role="alert" className="text-sm font-semibold text-error-primary">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="md" type="submit">Run report</Button>
        <Button size="md" color="secondary" onPress={onReset}>Reset filters</Button>
      </div>
    </form>
  )
}
