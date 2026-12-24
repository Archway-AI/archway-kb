import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import '@fontsource/instrument-sans/400.css'
import '@fontsource/instrument-sans/500.css'
import '@fontsource/instrument-sans/600.css'
import '@fontsource/geist-mono/400.css'
import '@archwayai/docs-ui/styles.css'
import '@archwayai/ui/styles.css'
import './studio.css'
import { StudioRoot } from '../workspace/StudioRoot.tsx'
import { StudioShell } from '../components/StudioShell.tsx'

export const metadata: Metadata = {
  title: 'Archway Knowledge Studio',
  description: 'Browse, debug retrieval, run hygiene queues and safely edit archway.kb.v1 knowledge.',
}

export const viewport: Viewport = { width: 'device-width', initialScale: 1 }

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-ds-theme="archway" data-ds-surface="app" data-ds-mode="light">
      <body>
        <StudioRoot>
          <StudioShell>{children}</StudioShell>
        </StudioRoot>
      </body>
    </html>
  )
}
