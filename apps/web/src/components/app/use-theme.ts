import { useCallback, useEffect, useState } from 'react'
import { applyTheme, isThemePreference, readThemePreference, THEME_KEY, writeThemePreference, type ThemePreference } from '@/lib/theme'

/**
 * Theme preference state. The initial value is read synchronously from storage, the same source as the inline boot script in `__root.tsx`,
 * so the first effect re-applies what the script already applied (no flash). Follows the system setting while on `system`, and the
 * `storage` event so another tab's choice shows here.
 */
export function useTheme() {
  const [preference, setPreference] = useState<ThemePreference>(() => (typeof window === 'undefined' ? 'system' : readThemePreference()))
  const [storageFailed, setStorageFailed] = useState(false)

  useEffect(() => {
    applyTheme(preference)
    if (preference !== 'system' || typeof matchMedia !== 'function') return
    const query = matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => applyTheme('system')
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [preference])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_KEY || event.key === null) setPreference(readThemePreference())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const choose = useCallback((next: ThemePreference) => {
    if (!isThemePreference(next)) return
    setPreference(next)
    setStorageFailed(!writeThemePreference(next))
  }, [])

  return { preference, choose, storageFailed }
}
