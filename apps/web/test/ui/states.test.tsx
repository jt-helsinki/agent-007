import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ProductStatusBadge, ReviewBadge } from '../../src/components/app/status-badge'
import { ErrorState, TableSkeleton } from '../../src/components/app/states'

// Server render of the presentational states: status is text (never colour alone), errors are announced, loading is announced once.
describe('product states', () => {
  it('status badges carry a text label next to the icon', () => {
    expect(renderToString(<ProductStatusBadge status="LISTED" />)).toContain('Listed')
    expect(renderToString(<ProductStatusBadge status="SOLD" />)).toContain('Sold')
    expect(renderToString(<ReviewBadge status="needs_review" />)).toContain('Needs review')
  })

  it('an error state is an alert with the public message only', () => {
    const html = renderToString(<ErrorState title="Could not load products" message="Something went wrong on the server." />)
    expect(html).toMatch(/role="alert"/)
    expect(html).toContain('Could not load products')
  })

  it('the loading skeleton announces itself as a status region', () => {
    expect(renderToString(<TableSkeleton rows={2} />)).toMatch(/role="status"/)
  })
})
