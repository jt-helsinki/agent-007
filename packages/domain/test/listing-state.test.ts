import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  LISTING_DESIRED_STATES, LISTING_DISPLAY_STATES, LISTING_OBSERVED_STATES, LISTING_OPERATION_STATES, deriveListingDisplay,
  type ListingDimensions, type ListingDisplayState,
} from '../src/index.ts'

const at = new Date('2026-11-28T10:00:00Z')
const dims = (over: Partial<ListingDimensions>): ListingDimensions => ({
  desired: 'active', observed: 'active', operation: 'idle', lastError: null, lastObservedAt: at, drift: false, ...over,
})

// The oracle is derived from docs/architecture.md section 6: "Listing dimensions: desired (active/inactive), observed
// (unknown/draft/active/inactive/sold), operation (idle/publishing/updating/delisting/failed), plus error, last observed time, and
// drift flag. Derived display state may be Publishing, Active, Delisting, Delisted, Failed, Sold, Unknown or Drift." The section does
// not order the states; the precedence (Sold, Failed, in-flight operation, Unknown, Drift, desired against observed) is the
// documented choice in src/listing-state.ts, and the tests below pin it.
// Oracle written independently of the implementation, one row per (observed, operation) with the answer per desired state
// when there is NO drift. [desired active, desired inactive]
const NO_DRIFT: Record<string, [ListingDisplayState, ListingDisplayState]> = {
  'unknown/idle': ['Unknown', 'Unknown'],
  'draft/idle': ['Publishing', 'Delisted'],
  'active/idle': ['Active', 'Delisting'],
  'inactive/idle': ['Publishing', 'Delisted'],
  'sold/idle': ['Sold', 'Sold'],
  'unknown/publishing': ['Publishing', 'Publishing'],
  'draft/publishing': ['Publishing', 'Publishing'],
  'active/publishing': ['Publishing', 'Publishing'],
  'inactive/publishing': ['Publishing', 'Publishing'],
  'sold/publishing': ['Sold', 'Sold'],
  'unknown/updating': ['Publishing', 'Publishing'],
  'draft/updating': ['Publishing', 'Publishing'],
  'active/updating': ['Publishing', 'Publishing'],
  'inactive/updating': ['Publishing', 'Publishing'],
  'sold/updating': ['Sold', 'Sold'],
  'unknown/delisting': ['Delisting', 'Delisting'],
  'draft/delisting': ['Delisting', 'Delisting'],
  'active/delisting': ['Delisting', 'Delisting'],
  'inactive/delisting': ['Delisting', 'Delisting'],
  'sold/delisting': ['Sold', 'Sold'],
  'unknown/failed': ['Failed', 'Failed'],
  'draft/failed': ['Failed', 'Failed'],
  'active/failed': ['Failed', 'Failed'],
  'inactive/failed': ['Failed', 'Failed'],
  'sold/failed': ['Sold', 'Sold'],
}

describe('listing display state: the full product of dimensions', () => {
  it('uses exactly the vocabulary of docs/architecture.md section 6', () => {
    const doc = readFileSync(join(import.meta.dirname, '../../../docs/architecture.md'), 'utf8')
    const flat = doc.replace(/\s+/g, ' ')
    expect(flat).toContain('desired (active/inactive), observed (unknown/draft/active/inactive/sold), operation (idle/publishing/updating/delisting/failed), plus error, last observed time, and drift flag')
    expect(flat).toContain(`Derived display state may be ${LISTING_DISPLAY_STATES.slice(0, -1).join(', ')} or ${LISTING_DISPLAY_STATES.at(-1)}`)
    expect(`${LISTING_DESIRED_STATES.join('/')}`).toBe('active/inactive')
    expect(LISTING_OBSERVED_STATES.join('/')).toBe('unknown/draft/active/inactive/sold')
    expect(LISTING_OPERATION_STATES.join('/')).toBe('idle/publishing/updating/delisting/failed')
  })

  it('has an oracle row for every (observed, operation) pair', () => {
    expect(Object.keys(NO_DRIFT)).toHaveLength(LISTING_OBSERVED_STATES.length * LISTING_OPERATION_STATES.length)
  })

  it('matches the documented precedence for all 200 combinations (desired x observed x operation x drift x error)', () => {
    let count = 0
    for (const desired of LISTING_DESIRED_STATES) {
      for (const observed of LISTING_OBSERVED_STATES) {
        for (const operation of LISTING_OPERATION_STATES) {
          for (const drift of [false, true]) {
            for (const lastError of [null, 'quota exceeded']) {
              count++
              const row = NO_DRIFT[`${observed}/${operation}`]
              expect(row, `${observed}/${operation}`).toBeDefined()
              let expected = row![desired === 'active' ? 0 : 1]
              // Drift outranks only the idle desired-vs-observed comparison (never Sold, Failed, in-flight operations or Unknown).
              if (drift && operation === 'idle' && observed !== 'unknown' && observed !== 'sold') expected = 'Drift'
              const result = deriveListingDisplay({ desired, observed, operation, drift, lastError, lastObservedAt: at })
              expect(result.state, JSON.stringify({ desired, observed, operation, drift, lastError })).toBe(expected)
              expect(LISTING_DISPLAY_STATES).toContain(result.state)
              expect(result.lastObservedAt).toBe(at)
              // the error is shown with Failed and only there
              expect(result.error).toBe(result.state === 'Failed' ? lastError : null)
            }
          }
        }
      }
    }
    expect(count).toBe(200)
  })

  it('never shows Active or Delisted when the remote state is unknown (observed state is never fabricated)', () => {
    for (const desired of LISTING_DESIRED_STATES) {
      for (const operation of ['idle'] as const) {
        for (const drift of [false, true]) {
          expect(deriveListingDisplay(dims({ desired, observed: 'unknown', operation, drift })).state).toBe('Unknown')
        }
      }
    }
  })

  it('shows Active only for observed active, desired active, idle and no drift', () => {
    for (const desired of LISTING_DESIRED_STATES) for (const observed of LISTING_OBSERVED_STATES) for (const operation of LISTING_OPERATION_STATES) for (const drift of [false, true]) {
      const state = deriveListingDisplay(dims({ desired, observed, operation, drift })).state
      expect(state === 'Active').toBe(desired === 'active' && observed === 'active' && operation === 'idle' && !drift)
    }
  })

  it('reports converging work and the reason', () => {
    expect(deriveListingDisplay(dims({ operation: 'publishing' }))).toMatchObject({ state: 'Publishing', converging: true, reason: 'operation_publishing' })
    expect(deriveListingDisplay(dims({ observed: 'inactive', desired: 'active' }))).toMatchObject({ state: 'Publishing', converging: true, reason: 'publish_owed' })
    expect(deriveListingDisplay(dims({ observed: 'active', desired: 'inactive' }))).toMatchObject({ state: 'Delisting', converging: true, reason: 'delist_owed' })
    expect(deriveListingDisplay(dims({}))).toMatchObject({ state: 'Active', converging: false })
    expect(deriveListingDisplay(dims({ operation: 'failed', lastError: null }))).toMatchObject({ state: 'Failed', error: null, reason: 'operation_failed_without_error' })
  })

  it('keeps the last observed time (null when never observed)', () => {
    expect(deriveListingDisplay(dims({ observed: 'unknown', lastObservedAt: null })).lastObservedAt).toBeNull()
  })
})
