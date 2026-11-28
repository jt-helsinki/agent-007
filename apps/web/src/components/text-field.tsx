import { useId } from 'react'

/** Minimal accessible field for the login and setup pages (not the final design): label, hint and error tied to the input. */
export function TextField(props: {
  label: string
  name: string
  type?: 'text' | 'email' | 'password'
  autoComplete: string
  value: string
  onChange: (value: string) => void
  error?: string
  hint?: string
  minLength?: number
  maxLength?: number
}) {
  const id = useId()
  const errorId = `${id}-error`
  const hintId = `${id}-hint`
  const describedBy = [props.hint ? hintId : null, props.error ? errorId : null].filter(Boolean).join(' ') || undefined
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium">
        {props.label}
      </label>
      <input
        id={id}
        name={props.name}
        type={props.type ?? 'text'}
        autoComplete={props.autoComplete}
        required
        minLength={props.minLength}
        maxLength={props.maxLength}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        aria-invalid={props.error ? true : undefined}
        aria-describedby={describedBy}
        className="w-full rounded-lg border border-primary px-3 py-2"
      />
      {props.hint && (
        <p id={hintId} className="text-tertiary text-sm">
          {props.hint}
        </p>
      )}
      {props.error && (
        <p id={errorId} className="text-error-primary text-sm">
          {props.error}
        </p>
      )}
    </div>
  )
}
