'use client'

import { useCallback, useSyncExternalStore } from 'react'

/** Whether a media query matches. False while rendering on the server. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (fn: () => void) => {
      const m = window.matchMedia(query)
      m.addEventListener('change', fn)
      return () => m.removeEventListener('change', fn)
    },
    [query],
  )
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  )
}

export const MOBILE_QUERY = '(max-width: 640px)'
export const NARROW_QUERY = '(max-width: 899px)'
export const WIDE_QUERY = '(min-width: 1280px)'
