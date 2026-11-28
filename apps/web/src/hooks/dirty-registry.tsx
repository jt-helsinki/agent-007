import { createContext, useContext, useMemo, useRef, type ReactNode } from 'react'

/**
 * Knows which parts of the page hold unsaved work (a dirty form, a photo still uploading). Sign-out asks it BEFORE the session is
 * disposed, and `discard()` tells every guard not to prompt again (the browser's own beforeunload prompt included).
 */
export type DirtyRegistry = {
  set: (id: string, dirty: boolean) => void
  isDirty: () => boolean
  discard: () => void
  isDiscarded: () => boolean
}

export function createDirtyRegistry(): DirtyRegistry {
  const dirty = new Set<string>()
  let discarded = false
  return {
    set: (id, value) => void (value ? dirty.add(id) : dirty.delete(id)),
    isDirty: () => dirty.size > 0,
    discard: () => void (discarded = true),
    isDiscarded: () => discarded,
  }
}

const Context = createContext<DirtyRegistry | null>(null)

export function DirtyRegistryProvider({ children }: { children: ReactNode }) {
  const registry = useMemo(createDirtyRegistry, [])
  return <Context.Provider value={registry}>{children}</Context.Provider>
}

/** The page's registry; a private one when there is no provider (tests, isolated forms). */
export function useDirtyRegistry(): DirtyRegistry {
  const context = useContext(Context)
  const fallback = useRef<DirtyRegistry | null>(null)
  if (context) return context
  fallback.current ??= createDirtyRegistry()
  return fallback.current
}
