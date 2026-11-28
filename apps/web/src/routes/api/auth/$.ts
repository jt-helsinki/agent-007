import { createFileRoute } from '@tanstack/react-router'
import { auth } from '../../../auth'

// Better Auth's HTTP API. Only these method + path pairs are served; everything else is 404 here (this also covers the
// parameterized Better Auth paths that disabledPaths cannot list). Uses the instance with public sign-up disabled;
// createAuth({ allowSignUp: true }) must never be used here.
const SERVED = new Set(['GET /get-session', 'POST /sign-in/email', 'POST /sign-out'])

function handle({ request }: { request: Request }) {
  const path = new URL(request.url).pathname.replace(/^\/api\/auth/, '')
  if (!SERVED.has(`${request.method} ${path}`)) return new Response('Not Found', { status: 404 })
  return auth.handler(request)
}

export const Route = createFileRoute('/api/auth/$')({
  server: { handlers: { GET: handle, POST: handle } },
})
