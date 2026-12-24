'use client'

import { useCallback, useMemo } from 'react'
import { useStudioNavigation, withQuery } from './navigation.tsx'

/**
 * Screen state kept in the query string, so filters survive a reload and can be shared. Writes
 * replace the history entry, so changing a filter never fills up the Back button. A value equal
 * to its default is left out of the URL.
 */
export function useUrlState<K extends string>(defaults: Record<K, string>): [Record<K, string>, (patch: Partial<Record<K, string | null>>) => void] {
  const { pathname, search, navigate } = useStudioNavigation()
  const query = search.toString()
  const defaultsKey = JSON.stringify(defaults)
  const values = useMemo(() => {
    const params = new URLSearchParams(query)
    const d = JSON.parse(defaultsKey) as Record<K, string>
    return Object.fromEntries((Object.keys(d) as K[]).map((k) => [k, params.get(k) ?? d[k]])) as Record<K, string>
  }, [query, defaultsKey])
  const set = useCallback(
    (patch: Partial<Record<K, string | null>>) => {
      const d = JSON.parse(defaultsKey) as Record<K, string>
      const normalized: Record<string, string | null> = {}
      for (const [k, v] of Object.entries(patch) as [K, string | null | undefined][]) normalized[k] = v === undefined || v === null || v === d[k] ? null : v
      navigate(withQuery(pathname, new URLSearchParams(query), normalized), { replace: true })
    },
    [navigate, pathname, query, defaultsKey],
  )
  return [values, set]
}
