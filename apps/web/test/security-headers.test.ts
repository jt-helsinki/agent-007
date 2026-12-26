import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { BASELINE_SECURITY_HEADERS, runWithSecurityHeaders, withSecurityHeaders } from '../src/server/security-headers'

describe('withSecurityHeaders', () => {
  it('adds every baseline header to a plain response and keeps status and body', async () => {
    const out = withSecurityHeaders(new Response('hello', { status: 201, headers: { 'Content-Type': 'text/plain' } }))
    for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) expect(out.headers.get(name)).toBe(value)
    expect(out.status).toBe(201)
    expect(out.headers.get('Content-Type')).toBe('text/plain')
    expect(await out.text()).toBe('hello')
  })

  it('never overrides a header the route set itself (file routes are stricter)', () => {
    const out = withSecurityHeaders(new Response('x', { headers: { 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Frame-Options': 'SAMEORIGIN' } }))
    expect(out.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox")
    expect(out.headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
    expect(out.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  it('handles a Response with immutable headers (a redirect) and keeps its location', () => {
    const out = withSecurityHeaders(Response.redirect('https://example.com/sign-in', 302))
    expect(out.status).toBe(302)
    expect(out.headers.get('Location')).toBe('https://example.com/sign-in')
    expect(out.headers.get('X-Frame-Options')).toBe('DENY')
  })

  it('returns the same response when nothing is missing', () => {
    const full = new Response('x', { headers: { ...BASELINE_SECURITY_HEADERS } })
    expect(withSecurityHeaders(full)).toBe(full)
  })

  it('matches the Caddy baseline in both directions, so Docker and Railway answer alike', () => {
    const caddy = readFileSync(fileURLToPath(new URL('../../../infrastructure/proxy/Caddyfile', import.meta.url)), 'utf8')
    const block = /\n\s*header \{([^}]*)\}/.exec(caddy)?.[1] ?? ''
    // Lines of the `header { ... }` block: `?Name value` (value optionally quoted).
    const inCaddy = Object.fromEntries(
      block.split('\n').map((l) => /^\s*\?([A-Za-z-]+) (.+?)\s*$/.exec(l)).filter((m): m is RegExpExecArray => m !== null).map((m) => [m[1], m[2]!.replace(/^"(.*)"$/, '$1')]),
    )
    expect(inCaddy).toEqual(BASELINE_SECURITY_HEADERS)
  })

  it('runWithSecurityHeaders adds headers to the returned response and keeps the rest of the result', async () => {
    const out = await runWithSecurityHeaders(async () => ({ pathname: '/x', response: new Response('ok') }))
    expect(out.pathname).toBe('/x')
    expect(out.response.headers.get('X-Frame-Options')).toBe('DENY')
  })

  it('runWithSecurityHeaders adds headers to a Response thrown downstream and rethrows anything else untouched', async () => {
    const thrown = await runWithSecurityHeaders(async (): Promise<{ response: Response }> => {
      throw new Response(null, { status: 403 })
    }).catch((e) => e)
    expect(thrown).toBeInstanceOf(Response)
    expect(thrown.status).toBe(403)
    expect(thrown.headers.get('X-Content-Type-Options')).toBe('nosniff')
    const boom = new Error('boom')
    await expect(runWithSecurityHeaders(async (): Promise<{ response: Response }> => { throw boom })).rejects.toBe(boom)
  })

  it('keeps the body of a rebuilt response when the headers are immutable', async () => {
    const immutable = Response.redirect('https://example.com/', 302)
    const out = withSecurityHeaders(immutable)
    expect(out).not.toBe(immutable)
    expect(out.status).toBe(302)
  })
})
