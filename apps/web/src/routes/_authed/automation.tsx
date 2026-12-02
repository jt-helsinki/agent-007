import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'
import { AutomationScreen } from '@/components/screens/automation-view'
import { AutomationProvider } from '@/hooks/use-automation'
import { browserAutomationApi } from '@/lib/automation-api.browser'
import { automationSearchSchema, compactAutomationSearch, type AutomationSearch } from '@/lib/automation'

const authed = getRouteApi('/_authed')

// Automation centre (task OPS01). Tab, filters and page are in the URL; the server filters and pages.
export const Route = createFileRoute('/_authed/automation')({
  validateSearch: (raw: Record<string, unknown>): AutomationSearch => automationSearchSchema.parse(raw),
  head: () => ({ meta: [{ title: 'Automation · Marketplace Manager' }] }),
  component: AutomationPage,
})

function AutomationPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { session } = Route.useRouteContext()
  const { workspace } = authed.useLoaderData()
  const value = useMemo(() => ({ api: browserAutomationApi, queryClient: session.queryClient, timeZone: workspace.timezone }), [session.queryClient, workspace.timezone])
  const go = useCallback((next: AutomationSearch, replace = false) => void navigate({ search: compactAutomationSearch(next), replace }), [navigate])
  return (
    <AutomationProvider value={value}>
      <AutomationScreen search={search} go={go} />
    </AutomationProvider>
  )
}
