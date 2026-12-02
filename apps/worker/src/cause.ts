/**
 * The cause for a log line: the error class and a short code only, and the same for a wrapped cause (the database driver's error sits under the ORM's:
 * `DrizzleQueryError code=unknown cause=error/XX000`). The message may hold SQL parameters, owner text or a secret, so it is never printed (task H04).
 */
export function causeOf(error: unknown): string {
  const part = (e: unknown): { name: string; code: string } => {
    const name = e instanceof Error && /^\w{1,60}$/.test(e.name) ? e.name : 'Error'
    const raw = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined
    return { name, code: typeof raw === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(raw) ? raw : 'unknown' }
  }
  const top = part(error)
  const cause = error instanceof Error ? error.cause : undefined
  const inner = cause instanceof Error ? part(cause) : null
  return `${top.name} code=${top.code}${inner ? ` cause=${inner.name}/${inner.code}` : ''}`
}
