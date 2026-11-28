import type { Json, ProductAuditEntryDto } from '../server/product-dto'
import { formatPrice } from './format'

// Turns an audit entry (docs/ui-data-contract.md `ProductAuditDto`) into text for the History tab. Pure. The server already masks
// credential-looking keys; this only formats. Storage keys and paths never reach the browser.

const ACTIONS: Record<string, string> = {
  'product.create': 'Product created',
  'product.update': 'Details edited',
  'product.image.add': 'Photo added',
  'product.image.delete': 'Photo removed',
  'product.image.reorder': 'Photos reordered',
  'product.image.set_primary': 'Primary photo changed',
}

export const actionLabel = (action: string): string => ACTIONS[action] ?? action.replace(/[._]/g, ' ')

const FIELD_NAMES: Record<string, string> = {
  originalTitle: 'Original title', title: 'Title', description: 'Description', keywords: 'Keywords', category: 'Category', condition: 'Condition',
  attributes: 'Attributes', cost: 'Cost', defaultPrice: 'Price', currency: 'Currency', location: 'Location', initialStock: 'Initial stock', sku: 'SKU',
}
export const auditFieldLabel = (field: string): string => FIELD_NAMES[field] ?? field

const isMoney = (value: unknown): value is { minor: string; currency: string } =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as Record<string, unknown>).minor === 'string' && typeof (value as Record<string, unknown>).currency === 'string'

export function formatAuditValue(value: Json | undefined, locale?: string): string {
  if (value === null || value === undefined || value === '') return '(empty)'
  if (isMoney(value)) return formatPrice(value as never, locale)
  if (Array.isArray(value)) return value.length === 0 ? '(empty)' : value.map((v) => formatAuditValue(v, locale)).join(', ')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export type AuditDetail = { label: string; from?: string; to?: string; text?: string }

export function describeAudit(entry: ProductAuditEntryDto, locale?: string): { title: string; details: AuditDetail[]; versionText?: string } {
  const title = actionLabel(entry.action)
  const change = (entry.change ?? {}) as { [key: string]: Json }
  const details: AuditDetail[] = []
  let versionText: string | undefined
  if (entry.action === 'product.update' && change.fields && typeof change.fields === 'object' && !Array.isArray(change.fields)) {
    for (const [field, pair] of Object.entries(change.fields as { [key: string]: Json })) {
      const { from, to } = (pair ?? {}) as { from?: Json; to?: Json }
      details.push({ label: auditFieldLabel(field), from: formatAuditValue(from, locale), to: formatAuditValue(to, locale) })
    }
    if (typeof change.versionFrom === 'number' && typeof change.versionTo === 'number') versionText = `Version ${change.versionFrom} to ${change.versionTo}`
  } else if (entry.action === 'product.create') {
    for (const [field, value] of Object.entries(change)) {
      if (field === 'status' || value === null || value === '' || (Array.isArray(value) && value.length === 0) || (typeof value === 'object' && value !== null && !Array.isArray(value) && !isMoney(value) && Object.keys(value).length === 0)) continue
      details.push({ label: auditFieldLabel(field), to: formatAuditValue(value, locale) })
    }
  } else if (entry.action === 'product.image.add') {
    const size = typeof change.bytes === 'number' ? `, ${Math.max(1, Math.round(change.bytes / 1024))} KB` : ''
    const position = typeof change.position === 'number' ? ` at position ${change.position + 1}` : ''
    details.push({ label: 'Photo', text: `${typeof change.mime === 'string' ? change.mime : 'image'}${size}, added${position}${change.primary === true ? ', set as primary' : ''}${change.derivatives === 'failed' ? ' (thumbnails could not be made)' : ''}` })
  } else if (entry.action === 'product.image.delete') {
    details.push({ label: 'Photo', text: `removed${change.wasPrimary === true ? ' (it was the primary photo)' : ''}; the original file was kept` })
  } else if (entry.action === 'product.image.reorder') {
    details.push({ label: 'Photos', text: Array.isArray(change.after) ? `${change.after.length} photos in a new order` : 'new order' })
  } else if (entry.action === 'product.image.set_primary') {
    details.push({ label: 'Primary photo', text: 'changed' })
  }
  return { title, details, versionText }
}

export function actorLabel(actor: ProductAuditEntryDto['actor']): string {
  if (actor.type === 'user') return actor.name ? actor.name : 'You'
  if (actor.type === 'worker') return 'Background worker'
  return actor.name ?? 'System'
}
