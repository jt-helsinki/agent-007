import { ClerkProvider } from '@clerk/tanstack-react-start';
import { createRootRouteWithContext, HeadContent, Outlet, Scripts, useRouter } from '@tanstack/react-router'
import { RouterProvider } from 'react-aria-components'
import appCss from '@/styles/globals.css?url'
import { themeBootScript } from '@/lib/theme'
import type { RouterContext } from '../router'

export const Route = createRootRouteWithContext<RouterContext>()({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'color-scheme', content: 'light dark' },
      { title: 'Marketplace Manager' },
    ],
    links: [{ rel: 'stylesheet', href: appCss }],
    // Sets the theme class before first paint (no flash). Reads localStorage inside try/catch.
    scripts: [{ children: themeBootScript }],
  }),
  component: RootDocument,
})

function RootDocument() {
  const router = useRouter()
  return (
    // suppressHydrationWarning: the inline theme script adds a class to <html> before React hydrates.
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body className="bg-primary text-primary">
        <ClerkProvider>
          {/* Links and buttons with an href from the component library navigate through the router (no full page load). */}
          <RouterProvider navigate={(to) => router.history.push(String(to))} useHref={(to) => router.history.createHref(String(to))}>
          <Outlet />
          </RouterProvider>
          <Scripts />
        </ClerkProvider>
      </body>
    </html>
  );
}
