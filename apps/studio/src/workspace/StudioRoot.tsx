'use client'

import type { ReactNode } from 'react'
import { DsThemeProvider } from '@archwayai/docs-ui/theme-provider'
import { KbProvider } from '../kb/context.tsx'

/**
 * Providers every Studio surface needs: the archway.kb.v1 client and the archway docs-ui theme, so
 * docs-ui's scope roots pick up the Warm Stone tokens from @archwayai/ui.
 */
export function StudioRoot({ apiBaseUrl = '', linkBase = '', children }: { apiBaseUrl?: string; linkBase?: string; children: ReactNode }) {
  return (
    <DsThemeProvider theme="archway" mode="light" canSwitch={false}>
      <KbProvider apiBaseUrl={apiBaseUrl} linkBase={linkBase}>
        {children}
      </KbProvider>
    </DsThemeProvider>
  )
}
