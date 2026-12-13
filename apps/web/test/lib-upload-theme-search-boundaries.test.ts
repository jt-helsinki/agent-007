// Mutation-testing additions (task C10): browser upload helper, theme preference, Products URL state and the server error mapper (no database).
import { afterEach, describe, expect, it, vi } from 'vitest'

const setResponseStatus = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-start/server', () => ({ setResponseStatus }))

import { ProductError, SuggestionError } from '@marketplace/db'
import { mapErrors, PRODUCT_ERROR_STATUS, SUGGESTION_ERROR_STATUS, toClientError } from '../src/server/fn-errors'
import { PublicError } from '../src/server/public-errors'
import { precheckFile, uploadImage } from '../src/lib/upload'
import { MAX_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_BYTES } from '../src/lib/limits'
import {
  applyTheme, isThemePreference, readThemePreference, resolveTheme, systemPrefersDark, THEME_CLASS, THEME_KEY, themeBootScript, writeThemePreference,
} from '../src/lib/theme'
import {
  activeFilterCount, clearFilters, compactSearch, hasActiveFilters, PAGE_SIZE, productsSearchSchema, searchToListInput, sortValue, withFilters, withPage, withSort, withSortValue,
} from '../src/lib/products-search'

afterEach(() => {
  setResponseStatus.mockReset()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('server error mapping', () => {
  it('keeps the status of every expected code', () => {
    expect(PRODUCT_ERROR_STATUS).toEqual({
      not_found: 404, sku_taken: 409, currency_required: 422, currency_mismatch: 422, stock_rejected: 422, too_many_images: 409, image_set_mismatch: 409, image_in_use: 409, video_not_primary: 422, product_listed: 409,
    })
    expect(SUGGESTION_ERROR_STATUS).toEqual({ suggestion_unavailable: 409, field_not_suggested: 422 })
    const product = toClientError('x', new ProductError('sku_taken'))
    expect(product).toBeInstanceOf(PublicError)
    expect(product).toMatchObject({ message: 'sku_taken', status: 409 })
    expect(toClientError('x', new SuggestionError('field_not_suggested'))).toMatchObject({ message: 'field_not_suggested', status: 422 })
    const pass = new PublicError('busy', 503)
    expect(toClientError('x', pass)).toBe(pass)
  })
  it('turns unexpected failures into a bare internal error and never leaks the text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const mapped = toClientError('label', new Error('secret detail'))
    expect(mapped.message).toBe('internal_error')
    expect(mapped.message).not.toContain('secret')
  })
  it('sets the response status when a function body fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(mapErrors('l', async () => 7)).resolves.toBe(7)
    expect(setResponseStatus).not.toHaveBeenCalled()
    await expect(mapErrors('l', async () => { throw new ProductError('not_found') })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    expect(setResponseStatus).toHaveBeenLastCalledWith(404)
    await expect(mapErrors('l', async () => { throw new Error('boom') })).rejects.toMatchObject({ message: 'internal_error' })
    expect(setResponseStatus).toHaveBeenLastCalledWith(500)
    setResponseStatus.mockReset()
    await expect(mapErrors('l', async () => { throw new PublicError('custom') })).rejects.toMatchObject({ message: 'custom' })
    expect(setResponseStatus).not.toHaveBeenCalled()
  })
})

describe('upload precheck', () => {
  it('judges photos by size and type and videos by their own limit', () => {
    expect(precheckFile({ type: 'image/png', size: 10 })).toBeNull()
    expect(precheckFile({ type: '', size: 10 })).toBeNull()
    expect(precheckFile({ type: 'image/png', size: 0 })?.code).toBe('image_empty')
    expect(precheckFile({ type: 'image/png', size: MAX_UPLOAD_BYTES })).toBeNull()
    expect(precheckFile({ type: 'image/png', size: MAX_UPLOAD_BYTES + 1 })?.code).toBe('image_too_large')
    expect(precheckFile({ type: 'image/gif', size: 10 })).toMatchObject({ code: 'image_unsupported_type', message: expect.stringContaining('JPEG') })
    expect(precheckFile({ type: 'video/mp4', size: 0 })?.code).toBe('video_empty')
    expect(precheckFile({ type: 'video/mp4', size: MAX_VIDEO_UPLOAD_BYTES })).toBeNull()
    expect(precheckFile({ type: 'video/mp4', size: MAX_VIDEO_UPLOAD_BYTES + 1 })?.code).toBe('video_too_large')
    expect(precheckFile({ type: '', size: MAX_UPLOAD_BYTES + 1, name: 'a.mov' })).toBeNull()
    expect(precheckFile({ type: 'video/mp4', size: 5 })).toBeNull()
  })
})

type Fake = ReturnType<typeof fakeXhr>
function fakeXhr() {
  const x = {
    opened: undefined as [string, string] | undefined, headers: {} as Record<string, string>, sent: undefined as unknown, aborted: 0,
    status: 0, responseText: '', withCredentials: false,
    upload: { onprogress: null as ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null },
    onload: null as (() => void) | null, onerror: null as (() => void) | null, onabort: null as (() => void) | null,
    open(m: string, u: string) { x.opened = [m, u] },
    setRequestHeader(n: string, v: string) { x.headers[n] = v },
    send(b: unknown) { x.sent = b },
    abort() { x.aborted++; x.onabort?.() },
  }
  return x
}
const photo = new File([new Uint8Array(4)], 'a.png', { type: 'image/png' })
const image = { id: 'i', state: 'ready' } as never

describe('uploadImage', () => {
  it('posts a photo as multipart with credentials and reports success', async () => {
    const x: Fake = fakeXhr()
    const p = uploadImage('a b', photo, { createXhr: () => x })
    expect(x.opened).toEqual(['POST', '/api/products/a%20b/images'])
    expect(x.withCredentials).toBe(true)
    expect(x.sent).toBeInstanceOf(FormData)
    expect((x.sent as FormData).get('file')).toBeInstanceOf(File)
    expect(x.headers).toEqual({})
    x.status = 201
    x.responseText = JSON.stringify({ image, productVersion: 3 })
    x.onload?.()
    await expect(p).resolves.toEqual({ ok: true, image, productVersion: 3, derivativesFailed: false })
  })
  it('flags failed derivatives', async () => {
    const x = fakeXhr()
    const p = uploadImage('p', photo, { createXhr: () => x })
    x.status = 201
    x.responseText = JSON.stringify({ image: { id: 'i', state: 'derivatives_failed' }, productVersion: 0 })
    x.onload?.()
    await expect(p).resolves.toMatchObject({ ok: true, derivativesFailed: true, productVersion: 0 })
  })
  it('sends a video as the raw body with its declared type', async () => {
    const x = fakeXhr()
    const video = new File([new Uint8Array(4)], 'a.mp4', { type: 'video/mp4' })
    void uploadImage('p', video, { createXhr: () => x })
    expect(x.sent).toBe(video)
    expect(x.headers).toEqual({ 'Content-Type': 'video/mp4' })
    const y = fakeXhr()
    void uploadImage('p', new File([new Uint8Array(4)], 'a.mov', { type: '' }), { createXhr: () => y })
    expect(y.headers).toEqual({ 'Content-Type': 'application/octet-stream' })
  })
  it('reports progress as a capped fraction and ignores unknown totals', async () => {
    const x = fakeXhr()
    const seen: number[] = []
    void uploadImage('p', photo, { createXhr: () => x, onProgress: (f) => seen.push(f) })
    x.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 })
    x.upload.onprogress?.({ lengthComputable: true, loaded: 9, total: 4 })
    x.upload.onprogress?.({ lengthComputable: false, loaded: 1, total: 4 })
    x.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 0 })
    expect(seen).toEqual([0.25, 1])
    const y = fakeXhr()
    void uploadImage('p', photo, { createXhr: () => y })
    expect(() => y.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 })).not.toThrow()
  })
  it('maps failures to a code, status, sentence and retry flag', async () => {
    const run = async (status: number, text: string) => {
      const x = fakeXhr()
      const p = uploadImage('p', photo, { createXhr: () => x })
      x.status = status
      x.responseText = text
      x.onload?.()
      return p
    }
    expect(await run(409, JSON.stringify({ error: 'too_many_images' }))).toMatchObject({ ok: false, code: 'too_many_images', status: 409, retryable: false, message: expect.stringContaining('at most') })
    expect(await run(503, 'not json')).toMatchObject({ ok: false, code: 'busy', status: 503, retryable: true })
    expect(await run(500, '{}')).toMatchObject({ ok: false, code: undefined, status: 500, retryable: true, message: 'Something went wrong. Try again.' })
    expect(await run(500, JSON.stringify({ error: 5 }))).toMatchObject({ code: undefined })
    expect(await run(200, JSON.stringify({ image, productVersion: 1 }))).toMatchObject({ ok: false, status: 200 })
    expect(await run(201, JSON.stringify({ image }))).toMatchObject({ ok: false })
    expect(await run(201, JSON.stringify({ productVersion: 1 }))).toMatchObject({ ok: false })
    expect(await run(201, 'null')).toMatchObject({ ok: false })
  })
  it('network errors and aborts are reported without a status', async () => {
    const x = fakeXhr()
    const p = uploadImage('p', photo, { createXhr: () => x })
    x.onerror?.()
    await expect(p).resolves.toEqual({ ok: false, code: undefined, status: 0, message: 'Could not reach the server. Check the connection and try again.', retryable: true })
    const y = fakeXhr()
    const controller = new AbortController()
    const q = uploadImage('p', photo, { createXhr: () => y, signal: controller.signal })
    controller.abort()
    expect(y.aborted).toBe(1)
    await expect(q).resolves.toEqual({ ok: false, code: 'aborted', status: 0, message: 'Upload cancelled.', retryable: false })
  })
})

const fakeRoot = () => {
  const on = new Set<string>()
  return { classList: { toggle: (c: string, force?: boolean) => { if (force) on.add(c); else on.delete(c) }, contains: (c: string) => on.has(c) } } as unknown as HTMLElement
}

describe('theme preference', () => {
  const store = (initial: string | null = null, fail = false) => {
    const data: Record<string, string> = initial === null ? {} : { [THEME_KEY]: initial }
    return {
      data,
      getItem: (k: string) => { if (fail) throw new Error('blocked'); return data[k] ?? null },
      setItem: (k: string, v: string) => { if (fail) throw new Error('full'); data[k] = v },
    }
  }
  it('validates, reads with a system fallback and writes safely', () => {
    expect(THEME_KEY).toBe('mm-theme')
    expect(THEME_CLASS).toBe('dark-mode')
    for (const v of ['light', 'dark', 'system']) expect(isThemePreference(v)).toBe(true)
    for (const v of ['', 'Dark', null, undefined, 1]) expect(isThemePreference(v)).toBe(false)
    expect(readThemePreference(store('dark'))).toBe('dark')
    expect(readThemePreference(store('light'))).toBe('light')
    expect(readThemePreference(store('bogus'))).toBe('system')
    expect(readThemePreference(store())).toBe('system')
    expect(readThemePreference(store('dark', true))).toBe('system')
    expect(readThemePreference(undefined)).toBe('system')
    const s = store()
    expect(writeThemePreference('dark', s)).toBe(true)
    expect(s.data[THEME_KEY]).toBe('dark')
    expect(writeThemePreference('dark', store(null, true))).toBe(false)
    expect(writeThemePreference('dark', undefined)).toBe(false)
  })
  it('resolves system by the media query and applies the class', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('dark', false)).toBe('dark')
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(prefers-color-scheme: dark)' }))
    expect(systemPrefersDark()).toBe(true)
    const root = fakeRoot()
    expect(applyTheme('system', root)).toBe('dark')
    expect(root.classList.contains('dark-mode')).toBe(true)
    expect(applyTheme('light', root)).toBe('light')
    expect(root.classList.contains('dark-mode')).toBe(false)
    vi.stubGlobal('matchMedia', () => { throw new Error('no') })
    expect(systemPrefersDark()).toBe(false)
    vi.stubGlobal('matchMedia', undefined)
    expect(systemPrefersDark()).toBe(false)
  })
  it('the boot script uses the same key and class', () => {
    expect(themeBootScript).toContain("localStorage.getItem('mm-theme')")
    expect(themeBootScript).toContain("classList.toggle('dark-mode'")
    for (const [pref, dark, expected] of [['dark', false, true], ['light', true, false], [null, true, true], [null, false, false], ['system', true, true]] as const) {
      const root = fakeRoot()
      vi.stubGlobal('localStorage', { getItem: () => pref })
      vi.stubGlobal('matchMedia', () => ({ matches: dark }))
      vi.stubGlobal('document', { documentElement: root })
      new Function(themeBootScript)()
      expect(root.classList.contains('dark-mode'), `${pref}/${dark}`).toBe(expected)
      vi.unstubAllGlobals()
    }
  })
})

describe('products URL state', () => {
  it('parses leniently: invalid values are dropped, numbers become text, pages are bounded', () => {
    expect(productsSearchSchema.parse({})).toEqual({})
    expect(productsSearchSchema.parse({ view: 'sold', q: ' lamp ', category: 5, condition: 'new', review: 'approved', sort: 'price', dir: 'asc', page: '3' })).toEqual({
      view: 'sold', q: 'lamp', category: '5', condition: 'new', review: 'approved', sort: 'price', dir: 'asc', page: 3,
    })
    expect(productsSearchSchema.parse({ view: 'x', q: '   ', sort: 'nope', dir: 'up', review: 'x', page: 'abc' })).toEqual({})
    expect(productsSearchSchema.parse({ page: 0 }).page).toBeUndefined()
    expect(productsSearchSchema.parse({ page: 100_000 }).page).toBe(100_000)
    expect(productsSearchSchema.parse({ page: 100_001 }).page).toBeUndefined()
    expect(productsSearchSchema.parse({ page: 1.5 }).page).toBeUndefined()
    expect(productsSearchSchema.parse({ q: 'x'.repeat(200) }).q).toHaveLength(200)
    expect(productsSearchSchema.parse({ q: 'x'.repeat(201) }).q).toBeUndefined()
    expect(productsSearchSchema.parse({ category: 'x'.repeat(101) }).category).toBeUndefined()
    expect(productsSearchSchema.parse({ condition: 'x'.repeat(61) }).condition).toBeUndefined()
    expect(productsSearchSchema.parse({ condition: 'x'.repeat(60) }).condition).toHaveLength(60)
  })
  it('maps the URL to the server list input', () => {
    expect(searchToListInput({})).toEqual({ page: 1, pageSize: PAGE_SIZE, sort: 'created', direction: 'desc' })
    expect(PAGE_SIZE).toBe(25)
    expect(searchToListInput({ view: 'all' })).not.toHaveProperty('statuses')
    expect(searchToListInput({ view: 'unlisted' }).statuses).toEqual(['UNLISTED'])
    expect(searchToListInput({ view: 'listed' }).statuses).toEqual(['LISTED'])
    expect(searchToListInput({ view: 'sold', q: 'a', category: 'c', condition: 'n', review: 'draft', sort: 'sku', dir: 'asc', page: 2 })).toEqual({
      page: 2, pageSize: 25, sort: 'sku', direction: 'asc', statuses: ['SOLD'], search: 'a', categories: ['c'], conditions: ['n'], reviewStatuses: ['draft'],
    })
  })
  it('compacts defaults away so equal states share one URL', () => {
    expect(compactSearch({ view: 'all', q: '', category: '', condition: '', review: undefined, page: 1, sort: 'created', dir: 'desc' })).toEqual({})
    expect(compactSearch({ sort: 'created', dir: 'asc' })).toEqual({ sort: 'created', dir: 'asc' })
    expect(compactSearch({ sort: 'sku', dir: 'desc' })).toEqual({ sort: 'sku', dir: 'desc' })
    expect(compactSearch({ view: 'sold', page: 2, q: 'a' })).toEqual({ view: 'sold', page: 2, q: 'a' })
    expect(compactSearch({ sort: 'created' })).toEqual({})
    expect(compactSearch({ dir: 'desc' })).toEqual({})
  })
  it('filters, pages and sorts', () => {
    expect(withFilters({ page: 4, q: 'a' }, { q: 'b' })).toEqual({ q: 'b' })
    expect(withFilters({ page: 4 }, { page: 2 })).toEqual({ page: 2 })
    expect(withPage({ q: 'a' }, 3)).toEqual({ q: 'a', page: 3 })
    expect(withPage({ q: 'a', page: 3 }, 1)).toEqual({ q: 'a' })
    expect(withSort({ page: 3 }, 'title')).toEqual({ sort: 'title', dir: 'asc' })
    expect(withSort({}, 'price')).toEqual({ sort: 'price', dir: 'desc' })
    expect(withSort({ sort: 'title', dir: 'asc' }, 'title')).toEqual({ sort: 'title', dir: 'desc' })
    expect(withSort({ sort: 'title', dir: 'desc' }, 'title')).toEqual({ sort: 'title', dir: 'asc' })
    expect(withSort({}, 'created')).toEqual({ sort: 'created', dir: 'asc' })
    expect(withSort({ sort: 'sku', dir: 'asc' }, 'created')).toEqual({})
    expect(withSort({ sort: 'sku' }, 'updated')).toEqual({ sort: 'updated', dir: 'desc' })
    expect(withSort({ sort: 'stock' }, 'sku')).toEqual({ sort: 'sku', dir: 'asc' })
  })
  it('knows when filters are active and clears them but keeps the sort', () => {
    expect(hasActiveFilters({})).toBe(false)
    expect(hasActiveFilters({ view: 'all', page: 2, sort: 'sku' })).toBe(false)
    for (const s of [{ view: 'sold' }, { q: 'a' }, { category: 'c' }, { condition: 'n' }, { review: 'draft' }] as const) expect(hasActiveFilters(s)).toBe(true)
    expect(clearFilters({ view: 'sold', q: 'a', page: 3, sort: 'sku', dir: 'asc' })).toEqual({ sort: 'sku', dir: 'asc' })
    expect(clearFilters({ q: 'a' })).toEqual({})
    expect(activeFilterCount({})).toBe(0)
    expect(activeFilterCount({ view: 'sold', q: 'a' })).toBe(0)
    expect(activeFilterCount({ category: 'c', condition: 'n', review: 'draft' })).toBe(3)
    expect(activeFilterCount({ condition: 'n' })).toBe(1)
  })
  it('sort values round trip', () => {
    expect(sortValue({})).toBe('created:desc')
    expect(sortValue({ sort: 'sku', dir: 'asc' })).toBe('sku:asc')
    expect(withSortValue({ q: 'a', page: 2 }, 'price:asc')).toEqual({ q: 'a', sort: 'price', dir: 'asc' })
    expect(withSortValue({ q: 'a', sort: 'sku' }, 'created:desc')).toEqual({ q: 'a' })
    const same = { q: 'a', page: 2 }
    expect(withSortValue(same, 'bogus')).toBe(same)
  })
})
