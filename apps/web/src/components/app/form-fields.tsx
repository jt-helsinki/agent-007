import { ChevronDown } from '@untitledui/icons'
import { useId, type ReactNode, type SelectHTMLAttributes } from 'react'
import { HintText } from '@/components/base/input/hint-text'
import { Label } from '@/components/base/input/label'
import { cx } from '@/utils/cx'

/**
 * Native select with the same look as the other inputs. A native control gives the platform picker on phones and full keyboard and
 * screen-reader support. Shows a required marker and an inline error tied to the control (aria-invalid + aria-describedby).
 */
export function SelectField({ label, options, error, hint, isRequired, className, ...props }: Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size'> & {
  label: string
  options: { value: string; label: string }[]
  error?: string
  hint?: ReactNode
  isRequired?: boolean
}) {
  const id = useId()
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined
  return (
    <div className={cx('flex w-full flex-col gap-1.5', className)}>
      <Label htmlFor={id} isRequired={isRequired} isInvalid={Boolean(error)}>
        {label}
      </Label>
      <div className="relative grid items-center">
        <select
          {...props}
          id={id}
          required={isRequired}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={cx(
            'appearance-none rounded-lg bg-primary py-2.5 pr-9 pl-3.5 text-md text-primary shadow-xs ring-1 ring-primary outline-hidden transition duration-100 ease-linear ring-inset focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed disabled:opacity-50',
            error && 'ring-error_subtle focus-visible:ring-error',
          )}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 size-4 stroke-[2.25px] text-fg-quaternary" />
      </div>
      {error ? (
        // A plain element: `HintText` is a react-aria `Text` and throws "Invalid slot" for its error slot outside a react-aria field (this is a native select).
        <p id={`${id}-error`} className="text-sm text-error-primary">
          {error}
        </p>
      ) : hint ? (
        <HintText id={`${id}-hint`}>{hint}</HintText>
      ) : null}
    </div>
  )
}

/** A titled group of fields (a fieldset with a legend, so assistive technology announces the group). */
export function FormSection({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <fieldset className="min-w-0 space-y-4 border-0 p-0">
      <legend className="float-left w-full">
        <span className="block text-md font-semibold text-primary">{title}</span>
        {description && <span className="mt-0.5 block text-sm font-normal text-tertiary">{description}</span>}
      </legend>
      <div className="clear-both grid gap-4 sm:grid-cols-2">{children}</div>
    </fieldset>
  )
}
