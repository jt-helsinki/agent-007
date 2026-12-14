import { createRouter } from '@tanstack/react-router'
import { createProductSession, type ProductApi, type ProductSession } from './collections'
import { clearProductsSearch } from './lib/list-memory'
import { routeTree } from './routeTree.gen'
import { createBrowserApi } from './session'

/** Context every route can read: the per-session TanStack DB collections and the API they call. Built per router (never at import time). */
export type RouterContext = { session: ProductSession; api: ProductApi }

export function getRouter() {
  const api = createBrowserApi()
  const session: ProductSession = createProductSession({
    api,
    // A 401 from any query or mutation (the 7-day session ended under an open tab): drop the cached data, then go to the sign-in page.
    onUnauthenticated: () => {
      clearProductsSearch()
      void session.dispose()
      if (typeof window !== 'undefined') window.location.assign('/sign-in')
    },
  })
  return createRouter({ routeTree, scrollRestoration: true, context: { session, api } satisfies RouterContext })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
