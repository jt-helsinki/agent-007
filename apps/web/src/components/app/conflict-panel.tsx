import { AlertTriangle } from '@untitledui/icons'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/base/buttons/button'
import { draftAsText, type FieldConflict, type FormField, type ProductFormValues } from '@/lib/product-form'

/**
 * Shown when the server answers `version_conflict` (or the product changed while the owner was editing). Lists every field where the
 * owner's draft differs from the latest saved values. Nothing is saved from here: "Keep my changes" only rebases the draft onto the
 * latest version, and the owner presses Save again after reviewing, so no change is overwritten silently.
 */
export function ConflictPanel({ conflicts, latestVersion, draft, onKeepMine, onUseLatest, onTakeField }: {
  conflicts: FieldConflict[]
  latestVersion: number
  draft: ProductFormValues
  onKeepMine: () => void
  onUseLatest: () => void
  onTakeField: (field: FormField) => void
}) {
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null)
  const panel = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const pendingFocus = useRef<string | null>(null)

  // Opening the panel moves focus to its heading and brings it into view: the owner pressed Save further down the form.
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    panel.current?.scrollIntoView?.({ block: 'start' })
  }, [])

  // After "Use latest" removes a row, focus the next row's button (or the previous one, or the heading when none is left).
  useEffect(() => {
    const target = pendingFocus.current
    if (!target) return
    pendingFocus.current = null
    const button = target === 'heading' ? null : panel.current?.querySelector<HTMLElement>(`[data-field="${target}"]`)
    ;(button ?? heading.current)?.focus()
  }, [conflicts])

  function take(field: FormField) {
    const index = conflicts.findIndex((c) => c.field === field)
    pendingFocus.current = conflicts[index + 1]?.field ?? conflicts[index - 1]?.field ?? 'heading'
    onTakeField(field)
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(draftAsText(draft, conflicts.map((c) => c.field)))
      setCopied('ok')
    } catch {
      setCopied('failed')
    }
  }
  return (
    <section ref={panel} aria-labelledby="conflict-title" className="space-y-4 rounded-xl border border-secondary bg-warning-primary p-4">
      <p role="alert" className="sr-only">Not saved. This product changed elsewhere. Review the differences.</p>
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-fg-warning-primary" aria-hidden="true" />
        <div className="space-y-1">
          <h2 id="conflict-title" ref={heading} tabIndex={-1} className="text-md font-semibold text-primary outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2">This product changed since you opened it</h2>
          <p className="text-sm text-secondary">
            Your edits were not saved. The latest saved version is {latestVersion}. {conflicts.length > 0 ? 'Compare the values below, then choose what to do.' : 'Your draft already matches it.'}
          </p>
        </div>
      </div>

      {conflicts.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-secondary bg-primary">
          <table className="w-full min-w-[32rem] text-left text-sm">
            <caption className="sr-only">Fields that differ between your draft and the latest saved product</caption>
            <thead className="bg-secondary text-xs text-quaternary">
              <tr>
                <th scope="col" className="px-3 py-2 font-semibold">Field</th>
                <th scope="col" className="px-3 py-2 font-semibold">Your value</th>
                <th scope="col" className="px-3 py-2 font-semibold">Latest saved value</th>
                <th scope="col" className="px-3 py-2 font-semibold"><span className="sr-only">Action</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-secondary align-top">
              {conflicts.map((c) => (
                <tr key={c.field}>
                  <th scope="row" className="px-3 py-2 font-medium text-primary">
                    {c.label}
                    {c.bothChanged && <span className="block text-xs font-normal text-tertiary">Changed on both sides</span>}
                  </th>
                  <td className="max-w-64 px-3 py-2 break-words whitespace-pre-wrap text-secondary">{c.mine || <span className="text-tertiary">(empty)</span>}</td>
                  <td className="max-w-64 px-3 py-2 break-words whitespace-pre-wrap text-secondary">{c.latest || <span className="text-tertiary">(empty)</span>}</td>
                  <td className="px-3 py-2">
                    <Button size="sm" color="link-color" data-field={c.field} onPress={() => take(c.field)} aria-label={`Use the latest value for ${c.label}`}>Use latest</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex flex-wrap gap-3">
        <Button size="md" onPress={onKeepMine}>Keep my changes on version {latestVersion}</Button>
        <Button size="md" color="secondary" onPress={onUseLatest}>Discard my changes</Button>
        {conflicts.length > 0 && <Button size="md" color="tertiary" onPress={copy}>Copy my values</Button>}
      </div>
      <p className="text-sm text-tertiary" role="status">
        {copied === 'ok' ? 'Your values were copied.' : copied === 'failed' ? 'Could not copy automatically. Select the values in the table and copy them.' : 'Keeping your changes does not save them: review the form, then choose Save changes.'}
      </p>
    </section>
  )
}
