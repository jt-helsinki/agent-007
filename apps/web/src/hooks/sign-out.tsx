import { createContext, useContext } from 'react'

/** The layout's sign-out (it checks unsaved work first). Screens that offer a Sign out button call this; a no-op outside the layout (tests). */
export const SignOutContext = createContext<() => void>(() => {})
export const useSignOut = () => useContext(SignOutContext)
