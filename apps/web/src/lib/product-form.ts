// Pure logic of the product forms: form values <-> server inputs, inline validation, change detection and the save-conflict helpers.
// Validation is the SERVER's own Zod schema (`createProductInput`, `productPatchInput`): the browser and the server cannot disagree.
// Money is parsed with the domain's `parseMoney` (exact decimal strings, never floats).
import { classifyEdit, isCurrency, MoneyError, moneyToJSON, parseMoney, CURRENCY_EXPONENTS, type Money } from '@marketplace/domain'
import type { ProductDto } from '../server/product-dto'
import { createProductInput, productPatchInput, type CreateProductInput, type UpdateProductInput } from '../server/product-schemas'
import { moneyInputText } from './format'

export const FORM_FIELDS = ['originalTitle', 'title', 'description', 'keywords', 'category', 'condition', 'location', 'currency', 'defaultPrice', 'cost'] as const
export type FormField = (typeof FORM_FIELDS)[number]
export type ProductFormValues = Record<FormField, string> & { sku: string; initialStock: string }
export type FieldErrors = Partial<Record<keyof ProductFormValues, string>>

export const FIELD_LABELS: Record<keyof ProductFormValues, string> = {
  sku: 'SKU', originalTitle: 'Original title', title: 'Title', description: 'Description', keywords: 'Keywords', category: 'Category',
  condition: 'Condition', location: 'Location', currency: 'Currency', defaultPrice: 'Price', cost: 'Cost', initialStock: 'Initial stock',
}

export const CURRENCY_CODES = Object.keys(CURRENCY_EXPONENTS) as (keyof typeof CURRENCY_EXPONENTS)[]
export const DEFAULT_INITIAL_STOCK = '1' // the typical item is one of a kind (PRODUCT.md)

export function emptyForm(defaultCurrency: string | null | undefined): ProductFormValues {
  return {
    sku: '', originalTitle: '', title: '', description: '', keywords: '', category: '', condition: '', location: '',
    currency: defaultCurrency && isCurrency(defaultCurrency) ? defaultCurrency : '', defaultPrice: '', cost: '', initialStock: DEFAULT_INITIAL_STOCK,
  }
}

export function formFromProduct(product: Pick<ProductDto, 'sku' | 'originalTitle' | 'title' | 'description' | 'keywords' | 'category' | 'condition' | 'location' | 'currency' | 'defaultPrice' | 'cost'>): ProductFormValues {
  return {
    sku: product.sku, originalTitle: product.originalTitle, title: product.title ?? '', description: product.description ?? '',
    keywords: product.keywords.join(', '), category: product.category ?? '', condition: product.condition ?? '', location: product.location ?? '',
    currency: product.currency, defaultPrice: moneyInputText(product.defaultPrice), cost: moneyInputText(product.cost), initialStock: '',
  }
}

export const splitKeywords = (text: string): string[] => [...new Set(text.split(',').map((k) => k.trim()).filter(Boolean))]
const trimmed = (value: string) => value.trim()

/** Normal form of a field, used for comparing (blank text and an empty list are the same as "none"). */
export function normalizedField(field: FormField, value: string): string {
  if (field === 'keywords') return splitKeywords(value).join('\u0000')
  return trimmed(value)
}

export function changedFields(base: ProductFormValues, draft: ProductFormValues): FormField[] {
  return FORM_FIELDS.filter((field) => normalizedField(field, base[field]) !== normalizedField(field, draft[field]))
}

const MONEY_MESSAGES: Record<string, string> = {
  invalid_format: 'Enter an amount such as 12.50 (digits and a decimal point, no currency symbol or thousands separator).',
  negative_not_allowed: 'The amount cannot be negative.',
  overflow: 'This amount is too large.',
  unknown_currency: 'Choose a currency first.',
}

function parseAmount(text: string, currency: string): { money: Money | null } | { error: string } {
  const value = text.trim()
  if (!value) return { money: null }
  if (!isCurrency(currency)) return { error: 'Choose a currency first.' }
  try {
    return { money: parseMoney(value, currency) }
  } catch (error) {
    if (error instanceof MoneyError) {
      if (error.code === 'too_many_decimals') {
        const places: number = CURRENCY_EXPONENTS[currency]
        return { error: places === 0 ? `${currency} has no decimal places.` : `${currency} allows ${places} decimal place${places === 1 ? '' : 's'}.` }
      }
      return { error: MONEY_MESSAGES[error.code] ?? 'Enter a valid amount.' }
    }
    return { error: 'Enter a valid amount.' }
  }
}

const LIMITS: Partial<Record<string, number>> = { originalTitle: 200, title: 200, description: 10_000, category: 100, condition: 60, location: 100 }

type Issue = { code: string; path: PropertyKey[]; maximum?: number | bigint; minimum?: number | bigint; message: string }

function issueMessage(field: string, issue: Issue): string {
  if (issue.code === 'too_small') return field === 'originalTitle' ? 'Enter the title as you know the item.' : field === 'initialStock' ? 'Enter a whole number from 0 to 1,000,000.' : 'This value is too short.'
  if (issue.code === 'too_big') {
    const max = LIMITS[field] ?? (typeof issue.maximum === 'number' ? issue.maximum : undefined)
    return field === 'initialStock' ? 'Enter a whole number from 0 to 1,000,000.' : max ? `Use at most ${max.toLocaleString('en')} characters.` : 'This value is too long.'
  }
  if (issue.code === 'invalid_format' && field === 'sku') return 'Start with a letter or digit, then use letters, digits, dot, dash or underscore (at most 64 characters).'
  if (issue.code === 'invalid_format' && field === 'currency') return 'Choose a currency.'
  if (field === 'keywords') return 'Use up to 50 keywords of at most 60 characters each, separated by commas.'
  if (field === 'initialStock') return 'Enter a whole number from 0 to 1,000,000.'
  return 'Check this value.'
}

function mapIssues(issues: readonly Issue[], errors: FieldErrors): void {
  for (const issue of issues) {
    const head = issue.path[0]
    const field = (typeof head === 'string' ? head : 'originalTitle') as keyof ProductFormValues
    // The first problem of a field wins.
    errors[field] ??= issueMessage(String(field), issue)
  }
}

export type CreateResult = { ok: true; input: CreateProductInput } | { ok: false; errors: FieldErrors }

/** Validates the add-product form. `currency` is required: the workspace has no default unless one is configured. */
export function validateCreateForm(values: ProductFormValues): CreateResult {
  const errors: FieldErrors = {}
  if (!isCurrency(values.currency)) errors.currency = 'Choose the currency this product is priced in.'
  const price = parseAmount(values.defaultPrice, values.currency)
  if ('error' in price) errors.defaultPrice = price.error
  const cost = parseAmount(values.cost, values.currency)
  if ('error' in cost) errors.cost = cost.error
  const stockText = values.initialStock.trim()
  let initialStock: number | undefined
  if (stockText === '') errors.initialStock = 'Enter the number of units in stock (0 is allowed).'
  else if (!/^\d+$/.test(stockText) || Number(stockText) > 1_000_000) errors.initialStock = 'Enter a whole number from 0 to 1,000,000.'
  else initialStock = Number(stockText)

  const raw: CreateProductInput = { originalTitle: values.originalTitle, keywords: splitKeywords(values.keywords) }
  if (values.sku.trim()) raw.sku = values.sku
  for (const field of ['title', 'description', 'category', 'condition', 'location'] as const) if (values[field].trim()) raw[field] = values[field]
  if (isCurrency(values.currency)) raw.currency = values.currency
  if (!('error' in price) && price.money) raw.defaultPrice = moneyToJSON(price.money)
  if (!('error' in cost) && cost.money) raw.cost = moneyToJSON(cost.money)
  if (initialStock !== undefined) raw.initialStock = initialStock

  const parsed = createProductInput.safeParse(raw)
  if (!parsed.success) mapIssues(parsed.error.issues as Issue[], errors)
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, input: raw }
}

export type PatchResult = { ok: true; patch: UpdateProductInput['patch']; changed: FormField[] } | { ok: false; errors: FieldErrors }

/** Builds the server patch holding ONLY the fields that differ from the loaded product. Changing the currency sends both amounts with it. */
export function buildPatch(base: ProductDto, values: ProductFormValues): PatchResult {
  const errors: FieldErrors = {}
  const changed = changedFields(formFromProduct(base), values)
  const patch: Record<string, unknown> = {}
  const currencyChanged = changed.includes('currency')
  if (currencyChanged && !isCurrency(values.currency)) errors.currency = 'Choose a currency.'
  const currency = currencyChanged ? values.currency : base.currency

  for (const field of changed) {
    if (field === 'currency') patch.currency = values.currency
    else if (field === 'keywords') patch.keywords = splitKeywords(values.keywords)
    else if (field === 'defaultPrice' || field === 'cost') continue
    else patch[field] = values[field]
  }
  for (const field of ['defaultPrice', 'cost'] as const) {
    if (!changed.includes(field) && !currencyChanged) continue
    const parsed = parseAmount(values[field], currency)
    if ('error' in parsed) errors[field] = parsed.error
    else patch[field] = parsed.money ? moneyToJSON(parsed.money) : null
  }
  if (Object.keys(errors).length === 0 && Object.keys(patch).length > 0) {
    const parsed = productPatchInput.safeParse(patch)
    if (!parsed.success) mapIssues(parsed.error.issues as Issue[], errors)
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, patch: patch as UpdateProductInput['patch'], changed }
}

/** Currency change in the edit form: amounts are never reinterpreted, so they are cleared until the owner types them in the new currency. */
export function withCurrency(values: ProductFormValues, base: ProductFormValues, currency: string): ProductFormValues {
  if (currency === base.currency) return { ...values, currency, defaultPrice: base.defaultPrice, cost: base.cost }
  return { ...values, currency, defaultPrice: '', cost: '' }
}

// ---- Save conflict (version_conflict) -------------------------------------------------------------------------------------------

export type FieldConflict = { field: FormField; label: string; mine: string; latest: string; /** both sides changed the field since the draft was loaded */ bothChanged: boolean }

/** The fields where the draft differs from the latest server values, and whether the other side also changed them. */
export function describeConflicts(base: ProductFormValues, draft: ProductFormValues, latest: ProductFormValues): FieldConflict[] {
  const out: FieldConflict[] = []
  for (const field of FORM_FIELDS) {
    const n = (v: string) => normalizedField(field, v)
    if (n(draft[field]) === n(latest[field])) continue
    out.push({ field, label: FIELD_LABELS[field], mine: draft[field], latest: latest[field], bothChanged: n(draft[field]) !== n(base[field]) && n(latest[field]) !== n(base[field]) })
  }
  return out
}

/**
 * "Reapply my changes": the draft is rebased onto the latest product. A field I edited keeps my value; a field I did not touch takes the
 * latest value. Nothing is saved: the owner reviews the result and presses Save again, so nothing is silently overwritten.
 */
export function rebaseDraft(base: ProductFormValues, draft: ProductFormValues, latest: ProductFormValues): ProductFormValues {
  const next = { ...draft }
  for (const field of FORM_FIELDS) if (normalizedField(field, draft[field]) === normalizedField(field, base[field])) next[field] = latest[field]
  return next
}

/** Plain text of the owner's draft for the "Copy my changes" action. */
export function draftAsText(draft: ProductFormValues, fields: readonly FormField[]): string {
  return fields.map((f) => `${FIELD_LABELS[f]}: ${draft[f] || '(empty)'}`).join('\n')
}

/** What saving the current changes would mean for approvals (the domain's own rule), shown BEFORE the owner saves. `none` when nothing changed. */
export function previewEditImpact(changed: readonly FormField[]): { kind: 'none' | 'state_only' | 'non_material' | 'material'; invalidatesApproval: boolean } {
  try {
    const { kind, invalidatesApproval } = classifyEdit(changed)
    return { kind, invalidatesApproval }
  } catch {
    return { kind: 'none', invalidatesApproval: false }
  }
}

/** The changed fields that are MATERIAL (what buyers see), by the domain's rule. */
export const materialFields = (changed: readonly FormField[]): FormField[] => changed.filter((field) => previewEditImpact([field]).invalidatesApproval)

/** The example amount shown in the price hint, from the currency's decimal places: 12.50, 12.500 or 1250. */
export function priceExample(currency: string): string {
  const exponent = isCurrency(currency) ? CURRENCY_EXPONENTS[currency] : 2
  return exponent === 0 ? '1250' : `12.${'50'.padEnd(exponent, '0')}`
}
