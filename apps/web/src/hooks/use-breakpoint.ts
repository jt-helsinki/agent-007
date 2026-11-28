import { useSyncExternalStore } from 'react'

export type Breakpoint = 'base' | 'sm' | 'md' | 'lg'
const QUERIES: [Breakpoint, string][] = [['lg', '(min-width: 1024px)'], ['md', '(min-width: 768px)'], ['sm', '(min-width: 640px)']]

/** Current width class (Tailwind sm/md/lg). Where `matchMedia` does not exist (server, tests) the widest layout is used. */
export function currentBreakpoint(): Breakpoint {
  if (typeof matchMedia !== 'function') return 'lg'
  for (const [name, query] of QUERIES) if (matchMedia(query).matches) return name
  return 'base'
}

function subscribe(onChange: () => void) {
  if (typeof matchMedia !== 'function') return () => {}
  const lists = QUERIES.map(([, query]) => matchMedia(query))
  lists.forEach((list) => list.addEventListener('change', onChange))
  return () => lists.forEach((list) => list.removeEventListener('change', onChange))
}

export function useBreakpoint(): Breakpoint {
  return useSyncExternalStore(subscribe, currentBreakpoint, () => 'lg')
}

const ORDER: Record<Breakpoint, number> = { base: 0, sm: 1, md: 2, lg: 3 }
export const atLeast = (current: Breakpoint, min: Breakpoint): boolean => ORDER[current] >= ORDER[min]
