import { formatMoney, isCurrency, moneyFromJSON, type MoneyJson } from '@marketplace/domain'

/** The browser's language, or `en` outside a browser. */
export function browserLocale(): string {
  try {
    return (typeof navigator !== 'undefined' && navigator.languages?.[0]) || 'en'
  } catch {
    return 'en'
  }
}

/**
 * Shows a money value with the locale's currency format. The amount goes through the exact decimal string of `formatMoney`
 * (never a float of the minor units), so large values keep every digit. An unknown currency is shown as the plain amount plus its code.
 */
export function formatPrice(value: MoneyJson | null | undefined, locale: string = browserLocale()): string {
  if (!value) return '—'
  try {
    const parsed = moneyFromJSON(value)
    const decimal = formatMoney(parsed)
    if (!isCurrency(parsed.currency)) return `${decimal} ${parsed.currency}`
    return new Intl.NumberFormat(locale, { style: 'currency', currency: parsed.currency }).format(decimal as unknown as number)
  } catch {
    return '—'
  }
}

/** Plain decimal text of a money value for an input ("12.50"), or '' when there is none. */
export function moneyInputText(value: MoneyJson | null | undefined): string {
  if (!value) return ''
  try {
    return formatMoney(moneyFromJSON(value))
  } catch {
    return ''
  }
}

/** Date and time in the viewer's time zone (or the given one). */
export function formatDateTime(iso: string, locale: string = browserLocale(), timeZone?: string | null): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: timeZone ?? undefined }).format(date)
  } catch {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
  }
}

export function formatDate(iso: string, locale: string = browserLocale(), timeZone?: string | null): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: timeZone ?? undefined }).format(date)
  } catch {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)
  }
}

export const formatCount = (value: number, locale: string = browserLocale()): string => new Intl.NumberFormat(locale).format(value)

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
