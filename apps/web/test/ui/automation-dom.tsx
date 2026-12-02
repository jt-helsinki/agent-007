// Render helpers of the Automation DOM tests: the screen inside the provider with a fake server layer and a fresh QueryClient.
import { QueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { AutomationScreen } from '../../src/components/screens/automation-view'
import { AutomationProvider } from '../../src/hooks/use-automation'
import type { Breakpoint } from '../../src/hooks/use-breakpoint'
import { compactAutomationSearch, type AutomationSearch } from '../../src/lib/automation'
import type { AutomationApi } from '../../src/lib/automation-api'
import { renderInRouter } from './dom'

export const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })

function Harness({ initial, breakpoint, onSearch }: { initial: AutomationSearch; breakpoint: Breakpoint; onSearch?: (s: AutomationSearch) => void }) {
  const [search, setState] = useState<AutomationSearch>(initial)
  const go = (next: AutomationSearch) => { const n = compactAutomationSearch(next); setState(n); onSearch?.(n) }
  return <AutomationScreen search={search} go={go} breakpoint={breakpoint} />
}

export async function renderAutomation(api: AutomationApi, { search = {}, breakpoint = 'lg', onSearch, queryClient = newClient(), pollMs = false }: { search?: AutomationSearch; breakpoint?: Breakpoint; onSearch?: (s: AutomationSearch) => void; queryClient?: QueryClient; pollMs?: number | false } = {}) {
  const result = await renderInRouter(<AutomationProvider value={{ api, queryClient, timeZone: 'UTC', pollMs }}><Harness initial={search} breakpoint={breakpoint} onSearch={onSearch} /></AutomationProvider>)
  return { ...result, queryClient }
}
