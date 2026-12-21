import { useEffect } from 'react'
import { Wgo } from './wgo'

interface Route {
  key?: string
  name: string
  params?: unknown
}

interface NavigationRefLike {
  getCurrentRoute?: () => Route | undefined
  current?: { getCurrentRoute?: () => Route | undefined } | null
}

/**
 * Screen views from React Navigation. Spread the handlers on your container:
 *
 * ```tsx
 * const navigationRef = useNavigationContainerRef()
 * <NavigationContainer ref={navigationRef} {...wgoNavigation(navigationRef)}>
 * ```
 *
 * A screen view is reported whenever the focused route changes (a different screen, or the same screen with other
 * params, as a new route). Screens are named `/<route name>`; `nameOf` renames them, or skips them with null.
 */
export function wgoNavigation(
  ref: NavigationRefLike,
  options?: { nameOf?: (route: Route) => string | null | undefined },
): { onReady: () => void; onStateChange: () => void } {
  let last: string | undefined
  const report = () => {
    try {
      const r = ref.getCurrentRoute?.() ?? ref.current?.getCurrentRoute?.()
      if (!r) return
      const id = r.key ?? `${r.name}:${JSON.stringify(r.params ?? null)}`
      if (id === last) return
      last = id
      const name = options?.nameOf ? options.nameOf(r) : `/${r.name}`
      if (name) Wgo.screen(name)
    } catch { /* never throw into the app */ }
  }
  return { onReady: report, onStateChange: report }
}

/**
 * Reports a screen view whenever `name` changes. With Expo Router, in the root layout:
 *
 * ```tsx
 * const pathname = usePathname()
 * useWgoScreen(pathname)
 * ```
 */
export function useWgoScreen(name: string | null | undefined): void {
  useEffect(() => {
    if (name) Wgo.screen(name)
  }, [name])
}
