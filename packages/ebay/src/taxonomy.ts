// Taxonomy mapping (task E02). eBay's Taxonomy API answers per category tree (one default tree per marketplace): suggestions for a text, a subtree for one
// category, and the item aspects of a LEAF category. Pure helpers; the calls (with an application token) are in adapter.ts. The enumeration words of an aspect
// (`SELECTION_ONLY`, `FREE_TEXT`, `NUMBER`, `MULTI`) are [U]: the contracts name the fields but not their values.
import { issue, type AttributeDefinition, type Category, type CategorySummary, type Condition, type ListingDraft, type ValidationIssue } from '@marketplace/integrations'
import type { CategoryRef, EbayAspect } from './wire.ts'
import { aspectsOf } from './listing-fields.ts'

const bound = (name: string): string => name.trim().slice(0, 200) || 'Category'

/** A suggestion is a LEAF ([D] getCategorySuggestions); ancestors run from its parent up to the root. */
export function summaryOfSuggestion(category: CategoryRef, ancestors: readonly CategoryRef[]): CategorySummary {
  return { id: category.categoryId, name: bound(category.categoryName), path: [...ancestors].reverse().map((a) => bound(a.categoryName)).concat(bound(category.categoryName)).slice(-20), leaf: true }
}

type Node = { category: CategoryRef; leafCategoryTreeNode?: boolean | null | undefined; childCategoryTreeNodes?: Node[] | null | undefined; parentCategoryTreeNodeHref?: string | null | undefined }
/** The subtree answer holds no ancestors, so the path is the category's own name (eBay offers no cheaper way; docs/ebay-adapter.md). */
export function categoryOfSubtree(node: Node): Category {
  const children = (node.childCategoryTreeNodes ?? []).map((c) => c.category.categoryId).slice(0, 500)
  const parent = /[?&]category_id=([0-9]{1,20})\b/.exec(node.parentCategoryTreeNodeHref ?? '')?.[1] ?? null
  const name = bound(node.category.categoryName)
  return { id: node.category.categoryId, name, path: [name], leaf: node.leafCategoryTreeNode === true || children.length === 0, parentId: parent, childIds: children }
}

const valuesOf = (a: EbayAspect): string[] => [...new Set((a.aspectValues ?? []).map((v) => v.localizedValue.trim()).filter((v) => v.length > 0))]
const MAX_VALUES = 2000

/** Aspects to attribute definitions. An enum whose list had to be cut accepts custom values (validation must not refuse a value the list no longer shows). */
export function attributesOf(aspects: readonly EbayAspect[]): AttributeDefinition[] {
  const out: AttributeDefinition[] = []
  const seen = new Set<string>()
  for (const a of aspects) {
    const key = a.localizedAspectName.trim().slice(0, 100)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    const all = valuesOf(a)
    const c = a.aspectConstraint
    const values = all.map((v) => v.slice(0, 500)).slice(0, MAX_VALUES)
    out.push({
      key,
      name: key,
      kind: values.length > 0 ? 'enum' : c?.aspectDataType === 'NUMBER' ? 'number' : 'text',
      required: c?.aspectRequired === true,
      multiValued: c?.itemToAspectCardinality === 'MULTI',
      allowedValues: values,
      allowCustomValues: values.length > 0 && (c?.aspectMode !== 'SELECTION_ONLY' || all.length > MAX_VALUES),
      maxLength: c?.aspectMaxLength && c.aspectMaxLength >= 1 ? c.aspectMaxLength : null,
    })
  }
  return out.slice(0, 500)
}

/** The conditions the contracts name (`ConditionEnum` words): a STATIC list, not filtered by category ([U] which ones a category accepts; eBay answers at publish). */
export const CONDITIONS: readonly Condition[] = [
  { code: 'NEW', label: 'New' }, { code: 'LIKE_NEW', label: 'Like new' }, { code: 'NEW_OTHER', label: 'New (other)' }, { code: 'NEW_WITH_DEFECTS', label: 'New with defects' },
  { code: 'CERTIFIED_REFURBISHED', label: 'Certified refurbished' }, { code: 'EXCELLENT_REFURBISHED', label: 'Excellent refurbished' }, { code: 'VERY_GOOD_REFURBISHED', label: 'Very good refurbished' },
  { code: 'GOOD_REFURBISHED', label: 'Good refurbished' }, { code: 'SELLER_REFURBISHED', label: 'Seller refurbished' },
  { code: 'USED_EXCELLENT', label: 'Used, excellent' }, { code: 'USED_VERY_GOOD', label: 'Used, very good' }, { code: 'USED_GOOD', label: 'Used, good' }, { code: 'USED_ACCEPTABLE', label: 'Used, acceptable' },
  { code: 'FOR_PARTS_OR_NOT_WORKING', label: 'For parts or not working' },
]

/** Item specifics against the category's aspects. An unknown name is a WARNING (eBay may accept custom item specifics, [U]); a value outside a selection-only list, too many values and a missing required aspect are errors. */
export function aspectIssues(aspects: readonly EbayAspect[], attributes: ListingDraft['attributes'], checkRequired: boolean): ValidationIssue[] {
  const defs = attributesOf(aspects)
  const out: ValidationIssue[] = []
  const given = aspectsOf(attributes)
  for (const [name, values] of Object.entries(given)) {
    const path = `attributes.${name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}`
    const def = defs.find((d) => d.key === name)
    if (!def) {
      out.push(issue(path, 'attribute_unknown', 'warning', 'This item specific is not one eBay lists for the category.'))
      continue
    }
    if (values.length === 0) out.push(issue(path, 'attribute_empty', 'error', 'This item specific has no value.'))
    if (values.length > 1 && !def.multiValued) out.push(issue(path, 'attribute_single_value', 'error', 'This item specific takes one value.'))
    if (def.kind === 'enum' && !def.allowCustomValues && values.some((v) => !def.allowedValues.includes(v))) out.push(issue(path, 'attribute_value_unknown', 'error', 'eBay does not offer this value for the item specific.'))
    if (def.maxLength !== null && values.some((v) => v.length > (def.maxLength as number))) out.push(issue(path, 'attribute_too_long', 'error', 'This value is longer than eBay accepts.'))
  }
  if (checkRequired) for (const d of defs) if (d.required && !Object.hasOwn(given, d.key)) out.push(issue(`attributes.${d.key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}`, 'attribute_required', 'error', 'eBay requires this item specific for the category.'))
  return out
}
