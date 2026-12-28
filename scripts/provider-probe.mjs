// Read-only live probe of Etsy and the eBay SANDBOX (task E06; docs/provider-verification.md). Run: node scripts/provider-probe.mjs
// Reads the repo-root .env itself (never copy it anywhere) and prints ONLY status codes, key names and schema verdicts: no value, header or body.
// Needs Node 24+ (it imports the .ts sources with type stripping). Only GET calls, plus the eBay client-credentials token request (it writes nothing). Refuses a non-sandbox eBay App ID.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const env = {}
for (const l of readFileSync(`${ROOT}/.env`, 'utf8').split('\n')) { const m = l.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2') }
const W = await import(`${ROOT}/packages/ebay/src/wire.ts`)
const E = await import(`${ROOT}/packages/etsy/src/wire.ts`)
const safe = (v) => (typeof v === 'string' && /^[A-Za-z0-9_ .-]{1,40}$/.test(v) ? v : '(not shown)')
const out = (k, v) => console.log(k.padEnd(34), v)
const shape = (o) => (o && typeof o === 'object' ? Object.keys(o).sort().join(',') : typeof o)
const verdict = (schema, body) => { const r = schema.safeParse(body); return r.success ? 'schema OK' : 'schema FAIL at ' + [...new Set(r.error.issues.map((i) => i.path.join('.') || '(root)'))].slice(0, 6).join(' | ') }
async function call(url, init) { const r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20000) }); let b; try { b = await r.json() } catch { b = undefined } return { r, b } }

try {
console.log('== ETSY (read only, app key, no sign-in)')
if (env.ETSY_API_KEY && env.ETSY_SHARED_SECRET) {
  const h = { 'x-api-key': `${env.ETSY_API_KEY}:${env.ETSY_SHARED_SECRET}`, accept: 'application/json' }
  const base = 'https://api.etsy.com/v3/application'
  let x = await call(`${base}/openapi-ping`, { headers: h }); out('GET openapi-ping', `${x.r.status} keys=${shape(x.b)}`)
  x = await call(`${base}/seller-taxonomy/nodes`, { headers: h }); out('GET seller-taxonomy/nodes', `${x.r.status} keys=${shape(x.b)} ${x.r.ok ? verdict(E.taxonomyNodesSchema, x.b) : 'error=' + safe(x.b?.error)}`)
  out('  headers x-ratelimit*', ['x-limit-per-second','x-remaining-today','x-limit-per-day'].map((k) => `${k}=${x.r.headers.get(k) ?? '-'}`).join(' '))
  const first = x.r.ok ? (function f(ns){ for (const n of ns) { if (!n.children?.length) return n.id; const c = f(n.children); if (c) return c } })(x.b.results) : undefined
  if (first) { const p = await call(`${base}/seller-taxonomy/nodes/${first}/properties`, { headers: h }); out('GET .../nodes/<leaf>/properties', `${p.r.status} keys=${shape(p.b)} ${p.r.ok ? verdict(E.taxonomyPropertiesSchema, p.b) : 'error=' + safe(p.b?.error)}`) }
} else out('ETSY', 'keys not set in .env: skipped')

console.log('== EBAY SANDBOX (read only, application token, no seller sign-in)')
const id = env.EBAY_APP_ID, sec = env.EBAY_CERT_ID
out('App ID is sandbox (-SBX-)', String(/-SBX-/i.test(id ?? '')))
if (id && sec && /-SBX-/i.test(id)) {
  const tk = await call('https://api.sandbox.ebay.com/identity/v1/oauth2/token', { method: 'POST', headers: { authorization: 'Basic ' + Buffer.from(`${id}:${sec}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'https://api.ebay.com/oauth/api_scope' }).toString() })
  out('POST oauth2/token (client cred.)', `${tk.r.status} keys=${shape(tk.b)} ${tk.r.ok ? verdict(W.tokenSchema, tk.b) + ' expires_in=' + tk.b.expires_in + ' refresh_token=' + ('refresh_token' in tk.b) : 'error=' + safe(tk.b?.error)}`)
  if (tk.r.ok) {
    const h = { authorization: 'Bearer ' + tk.b.access_token, accept: 'application/json' }
    const tax = 'https://api.sandbox.ebay.com/commerce/taxonomy/v1'
    let t = await call(`${tax}/get_default_category_tree_id?marketplace_id=EBAY_US`, { headers: h }); out('GET get_default_category_tree_id', `${t.r.status} keys=${shape(t.b)} ${t.r.ok ? verdict(W.categoryTreeIdSchema, t.b) : 'errorId=' + (t.b?.errors?.[0]?.errorId ?? '?')}`)
    if (t.r.ok) {
      const tree = t.b.categoryTreeId
      const s = await call(`${tax}/category_tree/${tree}/get_category_suggestions?q=${encodeURIComponent('mens running shoes')}`, { headers: h }); out('GET get_category_suggestions', `${s.r.status} keys=${shape(s.b)} ${s.r.ok ? verdict(W.suggestionsSchema, s.b) : 'errorId=' + (s.b?.errors?.[0]?.errorId ?? '?')}`)
      const cat = s.r.ok ? s.b.categorySuggestions?.[0]?.category?.categoryId : undefined
      if (cat) { const a = await call(`${tax}/category_tree/${tree}/get_item_aspects_for_category?category_id=${encodeURIComponent(cat)}`, { headers: h }); out('GET get_item_aspects_for_category', `${a.r.status} keys=${shape(a.b)} ${a.r.ok ? verdict(W.aspectsSchema, a.b) + ' aspects=' + (a.b.aspects?.length ?? 0) : 'errorId=' + (a.b?.errors?.[0]?.errorId ?? '?')}`) } else out('suggestions gave a category', 'no (aspects call skipped)')
    }
    const u = await call('https://api.sandbox.ebay.com/sell/inventory/v1/inventory_item?limit=1', { headers: h }); out('GET inventory w/ app token (expect 401/403)', `${u.r.status} errorId=${u.b?.errors?.[0]?.errorId ?? '-'}`)
  }
} else out('EBAY', 'sandbox keyset not usable: skipped')
} catch (e) { console.error('probe failed:', e?.name, e?.cause?.code ?? ''); process.exitCode = 1 }
