// Light, dark or follow the system. Standalone Studio stores the choice; an embedding host owns it.

export type ThemePreference = 'light' | 'dark' | 'system'
export type ThemeMode = 'light' | 'dark'

export const THEME_STORAGE_KEY = 'ks:theme'
export const THEME_PREFERENCES: readonly ThemePreference[] = ['light', 'dark', 'system']

export function parseThemePreference(raw: unknown): ThemePreference {
  return raw === 'light' || raw === 'dark' ? raw : 'system'
}

export function resolveThemeMode(pref: ThemePreference, systemDark: boolean): ThemeMode {
  if (pref === 'system') return systemDark ? 'dark' : 'light'
  return pref
}

/** Light → Dark → System → Light, for the header's single theme button. */
export function nextThemePreference(pref: ThemePreference): ThemePreference {
  return THEME_PREFERENCES[(THEME_PREFERENCES.indexOf(pref) + 1) % THEME_PREFERENCES.length] ?? 'system'
}

export const THEME_LABEL: Record<ThemePreference, string> = { light: 'Light', dark: 'Dark', system: 'System' }

/**
 * Inline and blocking in <head>, so the first paint already has the right mode. Reads the stored
 * preference, falls back to prefers-color-scheme, and never throws (storage can be blocked).
 */
export const THEME_INIT_SCRIPT = `(function(){var m='light';try{var p=localStorage.getItem('${THEME_STORAGE_KEY}');m=p==='light'||p==='dark'?p:(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')}catch(e){try{m=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}catch(e2){}}document.documentElement.dataset.dsMode=m})()`
