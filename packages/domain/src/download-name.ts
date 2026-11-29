// Download file names for stored images (task C08): `yyyy-MM-dd-HHmmss-<product-slug>[-n].<ext>`. Pure: the name is only for the
// browser's save dialog (Content-Disposition); storage keys stay random and immutable and no file is ever renamed.
// The slug is ASCII only (letters, digits, single hyphens), so the header never needs RFC 6266 `filename*`.

export const DOWNLOAD_SLUG_MAX = 60
export const DOWNLOAD_SLUG_FALLBACK = 'product'

const EXT_BY_MIME: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' }

/** File extension for a servable image or video mime; null for anything else (never invented). */
export function downloadExtension(mime: string): string | null {
  return EXT_BY_MIME[mime] ?? null
}

/**
 * ASCII-safe lower-case slug: accents are folded (NFKD, combining marks dropped), every other run of non-alphanumerics (quotes,
 * CR/LF, slashes, backslashes, dots, controls, emoji, non-Latin scripts) becomes ONE hyphen, edges are trimmed, length is bounded
 * (cut, then trimmed again so it never ends in a hyphen). Returns '' when nothing usable remains.
 */
export function slugifyForDownload(text: string, max: number = DOWNLOAD_SLUG_MAX): string {
  const folded = text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  const slug = folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug.slice(0, max).replace(/-+$/g, '')
}

/** Current title, else original title, else SKU; the first one that leaves a non-empty slug, else `product`. */
export function productSlugForDownload(p: { title: string | null; originalTitle: string; sku: string }): string {
  for (const candidate of [p.title, p.originalTitle, p.sku]) {
    const slug = slugifyForDownload(candidate ?? '')
    if (slug) return slug
  }
  return DOWNLOAD_SLUG_FALLBACK
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

/** `yyyy-MM-dd-HHmmss` in UTC (never the server's local time zone). Null for an invalid date. */
export function downloadTimestamp(at: Date | string | number): string | null {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return null
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

export type DownloadSibling = { id: string; createdAt: Date | string | number }

/**
 * 1 for the first image of a UTC second within one product, 2, 3 ... for later ones. Order is createdAt, then id (code unit order),
 * so the same set of rows always gives the same names. `siblings` must include the image itself; if it is missing, 1.
 */
export function downloadCollisionIndex(imageId: string, siblings: readonly DownloadSibling[]): number {
  const self = siblings.find((s) => s.id === imageId)
  if (!self) return 1
  const stamp = downloadTimestamp(self.createdAt)
  const same = siblings
    .filter((s) => downloadTimestamp(s.createdAt) === stamp)
    .map((s) => ({ id: s.id, ms: new Date(s.createdAt).getTime() }))
    .sort((a, b) => a.ms - b.ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return same.findIndex((s) => s.id === imageId) + 1
}

/** The file name, or null when the date is invalid or the mime has no extension. `index` > 1 appends `-<index>` to the slug. */
export function downloadFileName(input: { createdAt: Date | string | number; slug: string; mime: string; index?: number }): string | null {
  const stamp = downloadTimestamp(input.createdAt)
  const ext = downloadExtension(input.mime)
  if (!stamp || !ext) return null
  const slug = slugifyForDownload(input.slug) || DOWNLOAD_SLUG_FALLBACK
  const index = input.index !== undefined && Number.isInteger(input.index) && input.index > 1 ? `-${input.index}` : ''
  return `${stamp}-${slug}${index}.${ext}`
}

/**
 * `attachment; filename="..."`. The name is re-validated here as a last defence: only `[A-Za-z0-9._-]` is allowed, anything else
 * throws (so a bug can never put a quote, CR/LF, `;` or a path separator into a header). ASCII only, hence no `filename*`.
 */
export function attachmentDisposition(fileName: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(fileName) || fileName.includes('..')) throw new Error('unsafe download file name')
  return `attachment; filename="${fileName}"`
}
