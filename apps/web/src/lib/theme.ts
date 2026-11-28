// Light / dark / system theme preference. The preference lives in localStorage; every access is wrapped in try/catch because storage
// can be blocked (private mode, policy) or full, and the app must still work (it then follows the system setting for the session).
export type ThemePreference = 'light' | 'dark' | 'system'
export const THEME_KEY = 'mm-theme'
export const THEME_CLASS = 'dark-mode'
export const THEME_PREFERENCES: readonly ThemePreference[] = ['light', 'dark', 'system']

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

export const isThemePreference = (value: unknown): value is ThemePreference => value === 'light' || value === 'dark' || value === 'system'

function defaultStorage(): StorageLike | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** The stored preference; `system` when nothing valid is stored or storage is unavailable. */
export function readThemePreference(storage: StorageLike | undefined = defaultStorage()): ThemePreference {
  try {
    const value = storage?.getItem(THEME_KEY)
    return isThemePreference(value) ? value : 'system'
  } catch {
    return 'system'
  }
}

/** Stores the preference. Returns false when it could not be stored (the choice still applies for this page view). */
export function writeThemePreference(preference: ThemePreference, storage: StorageLike | undefined = defaultStorage()): boolean {
  try {
    if (!storage) return false
    storage.setItem(THEME_KEY, preference)
    return true
  } catch {
    return false
  }
}

export const resolveTheme = (preference: ThemePreference, systemPrefersDark: boolean): 'light' | 'dark' =>
  preference === 'system' ? (systemPrefersDark ? 'dark' : 'light') : preference

export function systemPrefersDark(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

/** Applies the preference to <html>: the `dark-mode` class (the Tailwind `dark:` variant and the dark token set). */
export function applyTheme(preference: ThemePreference, root: HTMLElement = document.documentElement): 'light' | 'dark' {
  const resolved = resolveTheme(preference, systemPrefersDark())
  root.classList.toggle(THEME_CLASS, resolved === 'dark')
  return resolved
}

/** Inline script for <head>: sets the class before first paint so there is no flash of the wrong theme. Same logic as above, no dependencies. */
export const themeBootScript = `(function(){try{var p=null;try{p=localStorage.getItem('${THEME_KEY}')}catch(e){}var d=p==='dark'||((p!=='light')&&matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('${THEME_CLASS}',d)}catch(e){}})()`
