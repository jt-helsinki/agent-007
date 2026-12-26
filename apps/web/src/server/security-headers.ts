// Baseline response headers (tasks H04, H01). The Docker stack gets the same set from Caddy (infrastructure/proxy/Caddyfile); Railway has no proxy of
// ours, so the app sets them itself. A header is set only when the app did not already (the file routes set their own, stricter ones), like Caddy's `?`.
// No HSTS: like the Caddyfile, it is an owner decision once TLS is final (it is hard to undo). A full script-src policy needs nonces (finding H04-F06).
export const BASELINE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
}

/** The request-middleware body: adds the headers to the response, and to a Response a downstream middleware throws (a refusal or redirect). */
export async function runWithSecurityHeaders<T extends { response: Response }>(next: () => Promise<T> | T): Promise<T> {
  try {
    const result = await next()
    return { ...result, response: withSecurityHeaders(result.response) }
  } catch (thrown) {
    throw thrown instanceof Response ? withSecurityHeaders(thrown) : thrown
  }
}

export function withSecurityHeaders(response: Response): Response {
  const missing = Object.entries(BASELINE_SECURITY_HEADERS).filter(([name]) => !response.headers.has(name))
  if (missing.length === 0) return response
  try {
    for (const [name, value] of missing) response.headers.set(name, value)
    return response
  } catch {
    // Immutable headers (a Response made by fetch or Response.redirect): rebuild it around the same body.
    const headers = new Headers(response.headers)
    for (const [name, value] of missing) headers.set(name, value)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}
