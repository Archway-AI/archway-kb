import { describe, expect, it } from 'vitest'
import { THEME_INIT_SCRIPT, THEME_STORAGE_KEY, nextThemePreference, parseThemePreference, resolveThemeMode } from '../src/kb/theme.ts'

function runScript(stored: string | null, systemDark: boolean, storageThrows = false) {
  const dataset: Record<string, string> = {}
  const env = {
    localStorage: {
      getItem: (k: string) => {
        if (storageThrows) throw new Error('blocked')
        return k === THEME_STORAGE_KEY ? stored : null
      },
    },
    matchMedia: () => ({ matches: systemDark }),
    document: { documentElement: { dataset } },
  }
  new Function('localStorage', 'matchMedia', 'document', THEME_INIT_SCRIPT)(env.localStorage, env.matchMedia, env.document)
  return dataset.dsMode
}

describe('theme', () => {
  it('resolves system against the OS setting', () => {
    expect(resolveThemeMode('system', true)).toBe('dark')
    expect(resolveThemeMode('system', false)).toBe('light')
    expect(resolveThemeMode('light', true)).toBe('light')
    expect(resolveThemeMode('dark', false)).toBe('dark')
  })

  it('treats anything unknown as system and cycles light → dark → system', () => {
    expect(parseThemePreference('nonsense')).toBe('system')
    expect(parseThemePreference(null)).toBe('system')
    expect(['light', 'dark', 'system'].map((p) => nextThemePreference(parseThemePreference(p)))).toEqual(['dark', 'system', 'light'])
  })

  it('sets data-ds-mode before paint from storage, then the OS', () => {
    expect(runScript('dark', false)).toBe('dark')
    expect(runScript('light', true)).toBe('light')
    expect(runScript(null, true)).toBe('dark')
    expect(runScript('system', false)).toBe('light')
    expect(runScript(null, true, true)).toBe('dark')
  })
})
