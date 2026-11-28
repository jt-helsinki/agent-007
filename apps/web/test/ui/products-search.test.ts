import { describe, expect, it } from 'vitest'
import { clearFilters, compactSearch, productsSearchSchema, searchToListInput, withFilters, withSort } from '../../src/lib/products-search'

const parse = (raw: Record<string, unknown>) => productsSearchSchema.parse(raw)

describe('Products URL state', () => {
  it('maps the view, search, filters, sort and page to the server list input', () => {
    const input = searchToListInput(parse({ view: 'listed', q: 'brass', category: 'Homeware', condition: 'Used', review: 'needs_review', sort: 'price', dir: 'asc', page: '3' }))
    expect(input).toEqual({
      page: 3, pageSize: 25, sort: 'price', direction: 'asc', statuses: ['LISTED'], search: 'brass',
      categories: ['Homeware'], conditions: ['Used'], reviewStatuses: ['needs_review'],
    })
  })

  it('treats "all" and missing values as no filter', () => {
    expect(searchToListInput(parse({ view: 'all' }))).toEqual({ page: 1, pageSize: 25, sort: 'created', direction: 'desc' })
  })

  it('drops unknown or invalid parameters instead of failing the page', () => {
    const search = parse({ view: 'nope', sort: 'secret', page: 'x', dir: 'up', q: '' })
    expect(search).toEqual({})
  })

  it('compacts defaults so equal states have one URL', () => {
    expect(compactSearch({ view: 'all', page: 1, sort: 'created', dir: 'desc', q: '' })).toEqual({})
  })

  it('a filter change returns to page 1', () => {
    expect(withFilters({ page: 4, view: 'all' }, { view: 'sold' })).toEqual({ view: 'sold' })
  })

  it('first click on a column sorts in its natural direction, a second click reverses', () => {
    expect(withSort({}, 'sku')).toEqual({ sort: 'sku', dir: 'asc' })
    expect(withSort({ sort: 'sku', dir: 'asc' }, 'sku')).toEqual({ sort: 'sku', dir: 'desc' })
    expect(withSort({ sort: 'created' }, 'price')).toEqual({ sort: 'price', dir: 'desc' })
  })

  it('clear filters keeps the sort', () => {
    expect(clearFilters({ view: 'sold', q: 'x', sort: 'stock', dir: 'asc', page: 2 })).toEqual({ sort: 'stock', dir: 'asc' })
  })
})
