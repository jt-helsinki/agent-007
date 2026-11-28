import { compactSearch, productsSearchSchema, type ProductsSearch } from './products-search'

// The Products filters survive a visit to a product: the detail page's back link returns to the same view, search, filters, sort and page
// (docs/product-design.md §2, "breadcrumb and back link retain filters"). Stored per browser tab (sessionStorage), validated on the way out.
const KEY = 'mm-products-search'

export function rememberProductsSearch(search: ProductsSearch, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const target = storage ?? sessionStorage
    target.setItem(KEY, JSON.stringify(compactSearch(search)))
  } catch {
    /* storage unavailable: the back link just goes to the unfiltered list */
  }
}

export function recallProductsSearch(storage?: Pick<Storage, 'getItem'>): ProductsSearch {
  try {
    const raw = (storage ?? sessionStorage).getItem(KEY)
    return raw ? compactSearch(productsSearchSchema.parse(JSON.parse(raw))) : {}
  } catch {
    return {}
  }
}

/** Forgets the remembered filters (sign-out and a 401: the next session must not inherit them). */
export function clearProductsSearch(storage?: Pick<Storage, 'removeItem'>): void {
  try {
    ;(storage ?? sessionStorage).removeItem(KEY)
  } catch {
    /* nothing to clear */
  }
}
