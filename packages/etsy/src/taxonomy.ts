// Seller taxonomy (task E04). `getSellerTaxonomyNodes` returns the WHOLE tree in one call (spec), so search, category reads and the
// leaf check run locally over a flattened copy, cached for a few hours per provider (the tree is the same for every shop). Pure helpers.
import type { AttributeDefinition, Category, CategorySummary } from '@marketplace/integrations'
import type { TaxonomyNode, TaxonomyProperty } from './wire.ts'

export type FlatNode = { readonly id: string; readonly name: string; readonly path: readonly string[]; readonly parentId: string | null; readonly childIds: readonly string[] }
export type FlatTree = { readonly order: readonly FlatNode[]; readonly byId: ReadonlyMap<string, FlatNode> }

/** Depth-first, in Etsy's order: a stable order for search pages. Names are bounded to the contract's 200 characters, paths to 20 levels. */
export function flattenTree(roots: readonly TaxonomyNode[]): FlatTree {
  const order: FlatNode[] = []
  const byId = new Map<string, FlatNode>()
  const visit = (node: TaxonomyNode, parentId: string | null, parentPath: readonly string[]) => {
    const name = node.name.trim().slice(0, 200) || `Category ${node.id}`
    const path = [...parentPath, name].slice(-20)
    const children = node.children ?? []
    const flat: FlatNode = { id: String(node.id), name, path, parentId, childIds: children.map((c) => String(c.id)).slice(0, 500) }
    if (byId.has(flat.id)) return
    order.push(flat)
    byId.set(flat.id, flat)
    for (const child of children) visit(child, flat.id, path)
  }
  for (const root of roots) visit(root, root.parent_id === null || root.parent_id === undefined ? null : String(root.parent_id), [])
  return { order, byId }
}

export const summaryOf = (n: FlatNode): CategorySummary => ({ id: n.id, name: n.name, path: [...n.path], leaf: n.childIds.length === 0 })
export const categoryOf = (n: FlatNode): Category => ({ ...summaryOf(n), parentId: n.parentId, childIds: [...n.childIds] })

/** Case-insensitive match on the name or the path; `parentId` limits to direct children. */
export function searchTree(tree: FlatTree, query: string, parentId: string | null | undefined): FlatNode[] {
  const q = query.trim().toLowerCase()
  return tree.order.filter((n) => (parentId === undefined || parentId === null || n.parentId === parentId) && (n.name.toLowerCase().includes(q) || n.path.join(' / ').toLowerCase().includes(q)))
}

/**
 * Taxonomy properties to attribute definitions. Only properties that support attributes (not variation-only ones). The key is the property id;
 * an enum's allowed values are the possible value NAMES (the adapter maps a name back to its `value_id`). A property without possible values
 * cannot be set (`updateListingProperty` needs value ids), so it is reported as text and refused by validation when used.
 */
export function attributesOf(properties: readonly TaxonomyProperty[]): AttributeDefinition[] {
  const out: AttributeDefinition[] = []
  const seen = new Set<string>()
  for (const p of properties) {
    if (p.supports_attributes === false) continue
    const key = String(p.property_id)
    if (seen.has(key)) continue
    seen.add(key)
    const values = [...new Set((p.possible_values ?? []).map((v) => v.name.trim().slice(0, 500)).filter((v) => v.length > 0))].slice(0, 2000)
    const name = (p.display_name ?? p.name ?? `Property ${key}`).trim().slice(0, 200) || `Property ${key}`
    out.push({ key, name, kind: values.length > 0 ? 'enum' : 'text', required: p.is_required, multiValued: p.is_multivalued === true, allowedValues: values, allowCustomValues: false, maxLength: null })
  }
  return out.slice(0, 500)
}
