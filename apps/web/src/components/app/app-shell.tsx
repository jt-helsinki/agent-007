import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import { Activity, BarChartSquare02, Home02, LogOut01, Menu02, Monitor01, Moon01, Package, Receipt, SearchLg, Settings01, ShoppingCart01, Sun, XClose } from '@untitledui/icons'
import { useEffect, useRef, useState, type FC, type FormEvent, type ReactNode } from 'react'
import { Button as AriaButton, Dialog as AriaDialog, Modal as AriaModal, ModalOverlay as AriaModalOverlay } from 'react-aria-components'
import { Avatar } from '@/components/base/avatar/avatar'
import { Dropdown } from '@/components/base/dropdown/dropdown'
import { Input } from '@/components/base/input/input'
import { THEME_PREFERENCES, type ThemePreference } from '@/lib/theme'
import type { AttentionReasonDto } from '@/server/operations-dto'
import { cx } from '@/utils/cx'
import { AttentionBanner } from './attention-banner'
import { useTheme } from './use-theme'

// Navigation of docs/product-design.md §2 limited to the screens that exist: Overview, Products, Marketplace listings (M04), Sales (S05), Reports (RPT02), Automation (OPS01) and Settings (OPS02). A destination is not linked until its task builds it: no dead links.
const NAV: { to: '/' | '/products' | '/listings' | '/sales' | '/reports' | '/automation' | '/settings'; label: string; icon: FC<{ className?: string }>; exact?: boolean }[] = [
  { to: '/', label: 'Overview', icon: Home02, exact: true },
  { to: '/products', label: 'Products', icon: Package },
  { to: '/listings', label: 'Listings', icon: ShoppingCart01 },
  { to: '/sales', label: 'Sales', icon: Receipt },
  { to: '/reports', label: 'Reports', icon: BarChartSquare02 },
  { to: '/automation', label: 'Automation', icon: Activity },
  { to: '/settings', label: 'Settings', icon: Settings01 },
]

function NavList({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav aria-label="Primary">
      <ul className="space-y-1">
        {NAV.map(({ to, label, icon: Icon, exact }) => (
          <li key={to}>
            <Link
              to={to}
              activeOptions={{ exact: Boolean(exact) }}
              onClick={onNavigate}
              className="flex items-center gap-3 rounded-md px-3 py-2 text-sm font-semibold text-secondary outline-focus-ring transition duration-100 ease-linear hover:bg-primary_hover focus-visible:outline-2 focus-visible:outline-offset-2 aria-[current=page]:bg-tertiary aria-[current=page]:text-primary"
            >
              <Icon className="size-5 shrink-0 text-fg-quaternary" aria-hidden="true" />
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  )
}

const THEME_ICON: Record<ThemePreference, FC<{ className?: string }>> = { light: Sun, dark: Moon01, system: Monitor01 }
const THEME_LABEL: Record<ThemePreference, string> = { light: 'Light', dark: 'Dark', system: 'System' }

function UserMenu({ email, onSignOut }: { email: string; onSignOut: () => void }) {
  const { preference, choose, storageFailed } = useTheme()
  return (
    <Dropdown.Root>
      <AriaButton
        aria-label={`Account menu for ${email}`}
        className="flex cursor-pointer items-center rounded-full outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        <Avatar size="sm" contentClassName="bg-secondary" initials={email.slice(0, 2).toUpperCase()} alt="" />
      </AriaButton>
      <Dropdown.Popover className="w-64">
        <div className="border-b border-secondary px-4 py-3">
          <p className="text-xs text-tertiary">Signed in as</p>
          <p className="truncate text-sm font-semibold text-primary">{email}</p>
        </div>
        <Dropdown.Menu aria-label="Account">
          <Dropdown.Section selectionMode="single" selectedKeys={[preference]} onSelectionChange={(keys) => {
            const next = [...keys][0]
            if (next === 'light' || next === 'dark' || next === 'system') choose(next)
          }} aria-label="Theme">
            <Dropdown.SectionHeader className="px-4 pt-2 pb-1 text-xs font-semibold text-tertiary">Theme</Dropdown.SectionHeader>
            {THEME_PREFERENCES.map((value) => (
              <Dropdown.Item key={value} id={value} label={THEME_LABEL[value]} icon={THEME_ICON[value]} />
            ))}
          </Dropdown.Section>
          <Dropdown.Separator />
          <Dropdown.Item id="sign-out" label="Sign out" icon={LogOut01} onAction={onSignOut} />
        </Dropdown.Menu>
        {storageFailed && <p className="border-t border-secondary px-4 py-2 text-xs text-tertiary">Your choice applies now but could not be saved in this browser.</p>}
      </Dropdown.Popover>
    </Dropdown.Root>
  )
}

function SearchBar() {
  const navigate = useNavigate()
  const [text, setText] = useState('')
  function submit(event: FormEvent) {
    event.preventDefault()
    const q = text.trim()
    void navigate({ to: '/products', search: q ? { q } : {} })
  }
  return (
    <form role="search" aria-label="Quick search by SKU or title" onSubmit={submit} className="min-w-0 flex-1 sm:max-w-md">
      <Input aria-label="Search products by SKU or title" placeholder="Search SKU or title" icon={SearchLg} size="sm" value={text} onChange={setText} type="search" />
    </form>
  )
}

export function AppShell({ workspaceName, email, onSignOut, signOutError, attention = [], children }: { workspaceName: string; email: string; onSignOut: () => void; signOutError?: string; attention?: AttentionReasonDto[]; children: ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  // The Products screen has its own search landmark: one named search per page.
  const showQuickSearch = pathname !== '/products'

  // After a navigation to another page, move focus to the main heading (screen reader users hear the new page; keyboard users start there).
  const previous = useRef(pathname)
  useEffect(() => {
    if (previous.current === pathname) return
    previous.current = pathname
    const target = document.querySelector<HTMLElement>('main [data-page-title]') ?? document.getElementById('main')
    target?.focus({ preventScroll: false })
  }, [pathname])
  return (
    <div className="min-h-dvh bg-primary lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
      <a href="#main" className="sr-only z-60 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary shadow-lg ring-1 ring-primary focus:not-sr-only focus:fixed focus:top-2 focus:left-2">
        Skip to main content
      </a>

      <aside className="hidden border-r border-secondary bg-secondary lg:block">
        <div className="sticky top-0 flex h-dvh flex-col gap-6 p-4">
          <p className="px-3 pt-1 text-md font-semibold text-primary">Marketplace Manager</p>
          <NavList />
        </div>
      </aside>

      <div className="flex min-w-0 flex-col">
        <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-secondary bg-primary px-4 py-2.5 sm:px-6">
          <AriaButton
            aria-label="Open navigation"
            onPress={() => setDrawerOpen(true)}
            className="-ml-1.5 flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-fg-secondary outline-focus-ring hover:bg-primary_hover focus-visible:outline-2 focus-visible:outline-offset-2 lg:hidden"
          >
            <Menu02 className="size-5" aria-hidden="true" />
          </AriaButton>
          <p className="hidden shrink-0 text-sm font-semibold text-primary sm:block lg:hidden">Marketplace Manager</p>
          <p className="hidden shrink-0 text-sm text-tertiary lg:block">{workspaceName}</p>
          {showQuickSearch ? <SearchBar /> : <span className="flex-1" />}
          <div className="ml-auto shrink-0">
            <UserMenu email={email} onSignOut={onSignOut} />
          </div>
        </header>

        <AttentionBanner reasons={attention} />

        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 outline-hidden sm:px-6 lg:py-8">
          {signOutError && (
            <p role="alert" className="mb-4 rounded-lg border border-error_subtle bg-error-primary p-3 text-sm text-error-primary">{signOutError}</p>
          )}
          {children}
        </main>
      </div>

      <AriaModalOverlay isOpen={drawerOpen} onOpenChange={setDrawerOpen} isDismissable className={({ isEntering, isExiting }) => cx('fixed inset-0 z-50 bg-overlay/60 lg:hidden', isEntering && 'animate-in duration-200 ease-out fade-in', isExiting && 'animate-out duration-150 ease-in fade-out')}>
        <AriaModal className={({ isEntering, isExiting }) => cx('fixed inset-y-0 left-0 w-72 max-w-[85vw] bg-secondary shadow-xl outline-hidden', isEntering && 'animate-in duration-200 ease-out slide-in-from-left', isExiting && 'animate-out duration-150 ease-in slide-out-to-left')}>
          <AriaDialog aria-label="Navigation" className="flex h-full flex-col gap-6 p-4 outline-hidden">
            <div className="flex items-center justify-between">
              <p className="px-3 text-md font-semibold text-primary">Marketplace Manager</p>
              <AriaButton aria-label="Close navigation" onPress={() => setDrawerOpen(false)} className="flex size-10 cursor-pointer items-center justify-center rounded-md text-fg-secondary outline-focus-ring hover:bg-primary_hover focus-visible:outline-2 focus-visible:outline-offset-2">
                <XClose className="size-5" aria-hidden="true" />
              </AriaButton>
            </div>
            <NavList onNavigate={() => setDrawerOpen(false)} />
            <p className="mt-auto px-3 text-xs text-tertiary">{workspaceName}</p>
          </AriaDialog>
        </AriaModal>
      </AriaModalOverlay>
    </div>
  )
}
