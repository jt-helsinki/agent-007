// Fixed fake data (task E02): a small category tree, the item aspects of two leaves, and the seller's business policies and location. Every value is invented.
export type FakeCategory = { readonly id: string; readonly name: string; readonly parent: string | null }
export const FAKE_CATEGORIES: readonly FakeCategory[] = [
  { id: '1', name: 'Home & Garden', parent: null },
  { id: '11', name: 'Mugs & Cups', parent: '1' },
  { id: '12', name: 'Plates', parent: '1' },
  { id: '2', name: 'Art', parent: null },
  { id: '21', name: 'Paintings', parent: '2' },
]
export const FAKE_LEAVES: readonly string[] = ['11', '12', '21']

export type FakeAspect = {
  localizedAspectName: string
  aspectConstraint: { aspectRequired: boolean; aspectDataType: string; aspectMode: string; itemToAspectCardinality: string; aspectMaxLength?: number }
  aspectValues?: { localizedValue: string }[]
}
const brand: FakeAspect = { localizedAspectName: 'Brand', aspectConstraint: { aspectRequired: true, aspectDataType: 'STRING', aspectMode: 'FREE_TEXT', itemToAspectCardinality: 'SINGLE', aspectMaxLength: 65 } }
const color: FakeAspect = {
  localizedAspectName: 'Color',
  aspectConstraint: { aspectRequired: false, aspectDataType: 'STRING', aspectMode: 'SELECTION_ONLY', itemToAspectCardinality: 'MULTI' },
  aspectValues: [{ localizedValue: 'Blue' }, { localizedValue: 'Red' }, { localizedValue: 'Green' }],
}
export const FAKE_ASPECTS: Readonly<Record<string, readonly FakeAspect[]>> = { '11': [brand, color], '12': [{ ...brand, aspectConstraint: { ...brand.aspectConstraint, aspectRequired: false } }], '21': [] }

export const FAKE_PAYMENT_POLICIES = [{ paymentPolicyId: '6001', name: 'Immediate payment' }] as const
export const FAKE_FULFILLMENT_POLICIES = [{ fulfillmentPolicyId: '6002', name: 'Standard shipping' }] as const
export const FAKE_RETURN_POLICIES = [{ returnPolicyId: '6003', name: '30 day returns' }] as const
export const FAKE_LOCATIONS = [{ merchantLocationKey: 'warehouse1', name: 'Main warehouse' }] as const

/** Personal data a real order carries and the adapter must never pass on. Tests assert none of it reaches an order, error or log. */
export const FAKE_BUYER_DECOYS = ['Decoy Buyer', 'decoy.buyer@example.com', '1 Decoy Street', 'Decoyville', '99999-DECOY', '+358 40 0000000'] as const
