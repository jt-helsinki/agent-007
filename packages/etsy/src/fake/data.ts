// Static shop data of the fake Etsy API (task E04): a small seller taxonomy, taxonomy properties, shipping and processing profiles, a return
// policy. Shapes follow the OpenAPI schemas the adapter reads (docs/etsy-adapter.md). Invented values: none of it comes from Etsy.
import type { TaxonomyNode, TaxonomyProperty } from '../wire.ts'

/** Leaves are 3 (Mugs), 4 (Bowls), 6 (Necklaces), 7 (Rings). */
export const FAKE_TAXONOMY: TaxonomyNode[] = [
  {
    id: 1, level: 0, name: 'Home & Living', parent_id: null,
    children: [
      { id: 2, level: 1, name: 'Kitchen & Dining', parent_id: 1, children: [{ id: 3, level: 2, name: 'Mugs', parent_id: 2, children: [] }, { id: 4, level: 2, name: 'Bowls', parent_id: 2, children: [] }] },
    ],
  },
  {
    id: 5, level: 0, name: 'Jewelry', parent_id: null,
    children: [{ id: 6, level: 1, name: 'Necklaces', parent_id: 5, children: [] }, { id: 7, level: 1, name: 'Rings', parent_id: 5, children: [] }],
  },
]

export const FAKE_LEAVES = [3, 4, 6, 7] as const

/** Property 200 is REQUIRED for every leaf (so the adapter's required-attribute check is exercised); 201 is optional and multivalued. */
export const FAKE_PROPERTIES: TaxonomyProperty[] = [
  {
    property_id: 200, name: 'Primary color', display_name: 'Primary color', is_required: true, supports_attributes: true, is_multivalued: false,
    possible_values: [{ value_id: 1, name: 'Black' }, { value_id: 2, name: 'White' }, { value_id: 3, name: 'Blue' }],
  },
  {
    property_id: 201, name: 'Occasion', display_name: 'Occasion', is_required: false, supports_attributes: true, is_multivalued: true,
    possible_values: [{ value_id: 11, name: 'Birthday' }, { value_id: 12, name: 'Wedding' }],
  },
  // A variation-only property: not offered as an attribute.
  { property_id: 300, name: 'Size', display_name: 'Size', is_required: false, supports_attributes: false, is_multivalued: false, possible_values: [{ value_id: 21, name: 'Small' }] },
]

export const FAKE_SHIPPING_PROFILES = [{ shipping_profile_id: 5001, title: 'Standard shipping' }, { shipping_profile_id: 5002, title: 'Express shipping' }]
export const FAKE_PROCESSING_PROFILES = [
  { readiness_state_id: 7001, readiness_state: 'ready_to_ship', min_processing_days: 1, max_processing_days: 3, processing_days_display_label: '1-3 business days' },
  { readiness_state_id: 7002, readiness_state: 'made_to_order', min_processing_days: 5, max_processing_days: 10, processing_days_display_label: '' },
]
export const FAKE_RETURN_POLICIES = [{ return_policy_id: 9001, accepts_returns: true, accepts_exchanges: false, return_deadline: 14 }]

export const WHO_MADE = ['i_did', 'someone_else', 'collective']
export const WHEN_MADE = [
  'made_to_order', '2020_2026', '2010_2019', '2007_2009', 'before_2007', '2000_2006', '1990s', '1980s', '1970s', '1960s', '1950s', '1940s',
  '1930s', '1920s', '1910s', '1900s', '1800s', '1700s', 'before_1700',
]
