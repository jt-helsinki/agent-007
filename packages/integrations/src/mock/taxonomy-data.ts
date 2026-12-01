// The mock's fixed category tree, conditions and policies (task M02). Small on purpose: enough to exercise leaf checks, required
// attributes, enum values and search pagination.
import type { AttributeDefinition, Condition, Policy, PolicyKind } from '../index.ts'

export type MockCategory = { readonly id: string; readonly name: string; readonly parentId: string | null; readonly attributes: readonly AttributeDefinition[] }

const colour: AttributeDefinition = { key: 'colour', name: 'Colour', kind: 'enum', required: true, multiValued: false, allowedValues: ['red', 'green', 'blue', 'black'], allowCustomValues: false, maxLength: null }
const brand: AttributeDefinition = { key: 'brand', name: 'Brand', kind: 'text', required: false, multiValued: false, allowedValues: [], allowCustomValues: false, maxLength: 40 }
const model: AttributeDefinition = { key: 'model', name: 'Model', kind: 'text', required: true, multiValued: false, allowedValues: [], allowCustomValues: false, maxLength: 40 }

export const MOCK_CATEGORIES: readonly MockCategory[] = [
  { id: 'cat-home', name: 'Home and garden', parentId: null, attributes: [] },
  { id: 'cat-lamps', name: 'Lamps', parentId: 'cat-home', attributes: [colour, brand] },
  { id: 'cat-furniture', name: 'Furniture', parentId: 'cat-home', attributes: [] },
  { id: 'cat-chairs', name: 'Chairs', parentId: 'cat-furniture', attributes: [colour] },
  { id: 'cat-tables', name: 'Tables', parentId: 'cat-furniture', attributes: [colour] },
  { id: 'cat-electronics', name: 'Electronics', parentId: null, attributes: [] },
  { id: 'cat-audio', name: 'Audio', parentId: 'cat-electronics', attributes: [model, brand] },
  { id: 'cat-cameras', name: 'Cameras', parentId: 'cat-electronics', attributes: [model, brand] },
]

export const MOCK_CONDITIONS: readonly Condition[] = [
  { code: 'new', label: 'New' },
  { code: 'used', label: 'Used' },
  { code: 'refurbished', label: 'Refurbished' },
]

export const MOCK_POLICIES: Readonly<Partial<Record<PolicyKind, readonly Policy[]>>> = {
  shipping: [
    { id: 'ship-standard', kind: 'shipping', name: 'Standard shipping', isDefault: true },
    { id: 'ship-express', kind: 'shipping', name: 'Express shipping', isDefault: false },
  ],
  returns: [{ id: 'returns-30', kind: 'returns', name: '30 day returns', isDefault: true }],
}

export const categoryPath = (id: string): string[] => {
  const out: string[] = []
  let current = MOCK_CATEGORIES.find((c) => c.id === id)
  while (current) {
    out.unshift(current.name)
    const parent: string | null = current.parentId
    current = parent === null ? undefined : MOCK_CATEGORIES.find((c) => c.id === parent)
  }
  return out
}

export const isLeaf = (id: string): boolean => !MOCK_CATEGORIES.some((c) => c.parentId === id)
