import { Link } from '@tanstack/react-router'
import { AlertTriangle } from '@untitledui/icons'
import type { AttentionReasonDto } from '@/server/operations-dto'

/**
 * App-wide banner (task OPS02): shown when something needs the owner's attention (recovery mode, the worker not responding, Telegram
 * rejected or in conflict, a backup that failed or is more than 48 hours old). A polite status region: it is present on every screen but
 * does not interrupt. The reasons come from the server's health check; the details live on the Settings screen.
 */
export function AttentionBanner({ reasons }: { reasons: AttentionReasonDto[] }) {
  if (reasons.length === 0) return null
  const recovery = reasons.some((r) => r.code === 'recovery_mode')
  return (
    <section role="status" aria-label="System attention" className="border-b border-secondary bg-warning-primary px-4 py-3 sm:px-6">
      <div className="mx-auto flex w-full max-w-7xl items-start gap-3">
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-fg-warning-primary" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1 text-sm">
          <p className="font-semibold text-primary">{recovery ? 'Recovery mode' : reasons.length === 1 ? 'Needs attention' : `${reasons.length} things need attention`}</p>
          <ul className="space-y-0.5 text-secondary">
            {reasons.map((reason) => (
              <li key={reason.code}>
                <span className="font-medium text-primary">{reason.title}.</span> {reason.detail}
              </li>
            ))}
          </ul>
          <Link to="/settings" className="inline-block font-semibold text-primary underline underline-offset-2 outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2">
            Open settings and status
          </Link>
        </div>
      </div>
    </section>
  )
}
