// Shared wire shapes. Everything an adapter returns is plain JSON (strings, numbers, booleans, arrays, objects): timestamps are
// ISO 8601 strings, money is the domain wire format `{ minor: "1234", currency: "EUR" }` (never a bigint or a float).
import { isCurrency, type Currency } from '@marketplace/domain'
import { z } from 'zod'

/** Local, lower-case provider key. Same format as the `marketplace_accounts_provider_key_format` CHECK. */
export const PROVIDER_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/
export const providerKeySchema = z.string().regex(PROVIDER_KEY_PATTERN)

/** ISO 8601 instant with an offset or Z. */
export const isoTimestampSchema = z.iso.datetime({ offset: true })

/** Opaque provider identifier (listing, offer, order, category, policy ...). Printable, no whitespace, bounded. */
export const remoteIdSchema = z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/, 'printable ASCII without spaces')

/** Opaque pagination cursor. The caller stores it only after the page was persisted. */
export const cursorSchema = z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/, 'printable ASCII without spaces')

/** Short lower_snake machine code. */
export const machineCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)

export const currencySchema = z.string().refine((c): c is Currency => isCurrency(c), 'unknown or unsupported currency') as unknown as z.ZodType<Currency>

/** Domain money wire format. Amount strings must fit an int64 (the database column). */
export const moneySchema = z.strictObject({
  minor: z.string().regex(/^-?(0|[1-9]\d{0,18})$/).refine((s) => {
    if (!/^-?\d{1,19}$/.test(s)) return true // the regex check above already reports it; zod runs every check
    const n = BigInt(s)
    return n >= -(2n ** 63n) && n <= 2n ** 63n - 1n
  }, 'outside the signed 64-bit range'),
  currency: currencySchema,
})
export type MoneyWire = z.infer<typeof moneySchema>

export const countryCodeSchema = z.string().regex(/^[A-Z]{2}$/)

/** A page of results. `nextCursor` null means the last page. */
export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.strictObject({ items: z.array(item).max(1000), nextCursor: cursorSchema.nullable() })
export type Page<T> = { readonly items: readonly T[]; readonly nextCursor: string | null }

export const pageRequestSchema = z.strictObject({
  cursor: cursorSchema.nullable().optional(),
  limit: z.number().int().min(1).max(200).optional(),
})
