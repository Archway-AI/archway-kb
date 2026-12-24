'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { DsThemeProvider } from '@archwayai/docs-ui/theme-provider'
import { KbProvider } from '../kb/context.tsx'
import { HostNavigation, NextNavigation, type HostNavigate } from '../kb/navigation.tsx'
import { THEME_STORAGE_KEY, parseThemePreference, resolveThemeMode, type ThemeMode, type ThemePreference } from '../kb/theme.ts'

export interface ThemeContextValue {
  preference: ThemePreference
  resolved: ThemeMode
  setPreference: (pref: ThemePreference) => void
  /** True when an embedding host owns the mode: Studio neither stores nor applies it. */
  controlled: boolean
}

const ThemeContext = createContext<ThemeContextValue>({ preference: 'system', resolved: 'light', setPreference: () => {}, controlled: true })

export const useTheme = () => useContext(ThemeContext)

const prefListeners = new Set<() => void>()
const readPref = (): ThemePreference => {
  try {
    return parseThemePreference(localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return 'system'
  }
}
const subscribePref = (fn: () => void) => {
  prefListeners.add(fn)
  const onStorage = (e: StorageEvent) => e.key === THEME_STORAGE_KEY && fn()
  window.addEventListener('storage', onStorage)
  return () => {
    prefListeners.delete(fn)
    window.removeEventListener('storage', onStorage)
  }
}
const DARK_QUERY = '(prefers-color-scheme: dark)'
const subscribeScheme = (fn: () => void) => {
  const mq = window.matchMedia(DARK_QUERY)
  mq.addEventListener('change', fn)
  return () => mq.removeEventListener('change', fn)
}
const readScheme = () => window.matchMedia(DARK_QUERY).matches
const subscribeNothing = () => () => {}

/** Standalone: preference in localStorage, system mode from matchMedia, mode written to <html>. */
function StandaloneTheme({ children }: { children: (value: ThemeContextValue, mounted: boolean) => ReactNode }) {
  const preference = useSyncExternalStore(subscribePref, readPref, () => 'system' as const)
  const systemDark = useSyncExternalStore(subscribeScheme, readScheme, () => false)
  const mounted = useSyncExternalStore(subscribeNothing, () => true, () => false)
  const resolved = resolveThemeMode(preference, systemDark)
  useEffect(() => {
    document.documentElement.dataset.dsMode = resolved
  }, [resolved])
  const setPreference = useCallback((pref: ThemePreference) => {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, pref)
    } catch {
      // Storage can be blocked: the choice lasts for this page only.
    }
    for (const l of [...prefListeners]) l()
  }, [])
  const value = useMemo(() => ({ preference, resolved, setPreference, controlled: false }), [preference, resolved, setPreference])
  return <>{children(value, mounted)}</>
}

export interface StudioRootProps {
  apiBaseUrl?: string
  linkBase?: string
  /**
   * Host-controlled mode. When set, Studio never reads or writes the theme itself. Embedded (with
   * `location`) the mode is always controlled: left out, it is 'light'.
   */
  mode?: ThemeMode
  /** Embedded location. Without it Studio reads the Next App Router. */
  location?: { pathname: string; search?: string }
  navigate?: HostNavigate
  /** Window-wide keyboard shortcuts, screen keys such as Proposals triage included. Default on (standalone). */
  shortcuts?: boolean
  children: ReactNode
}

/**
 * Providers every Studio surface needs: navigation, the archway docs-ui theme and the archway.kb.v1
 * client. Before mount the docs-ui scope roots carry no mode, so the server HTML inherits whatever
 * the blocking theme script put on <html> and never flashes light under a dark page.
 */
export function StudioRoot({ apiBaseUrl = '', linkBase = '', mode, location, navigate, shortcuts = true, children }: StudioRootProps) {
  const body = (themeValue: ThemeContextValue, dsMode: ThemeMode | undefined) => {
    const inner = (
      <ThemeContext.Provider value={themeValue}>
        <DsThemeProvider theme="archway" mode={dsMode} canSwitch={!themeValue.controlled}>
          <KbProvider apiBaseUrl={apiBaseUrl} linkBase={linkBase} shortcuts={shortcuts}>
            {children}
          </KbProvider>
        </DsThemeProvider>
      </ThemeContext.Provider>
    )
    return location ? (
      <HostNavigation pathname={location.pathname} search={location.search} navigate={navigate} linkBase={linkBase}>
        {inner}
      </HostNavigation>
    ) : (
      <NextNavigation linkBase={linkBase}>{inner}</NextNavigation>
    )
  }
  // Embedded Studio never touches the host's <html> or localStorage, even when the host gives no mode.
  const controlled = mode ?? (location ? 'light' : undefined)
  if (controlled) return body({ preference: controlled, resolved: controlled, setPreference: () => {}, controlled: true }, controlled)
  return <StandaloneTheme>{(value, mounted) => body(value, mounted ? value.resolved : undefined)}</StandaloneTheme>
}
