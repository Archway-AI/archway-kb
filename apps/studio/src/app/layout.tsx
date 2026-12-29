import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import '@fontsource/instrument-sans/400.css'
import '@fontsource/instrument-sans/500.css'
import '@fontsource/instrument-sans/600.css'
import '@fontsource/geist-mono/400.css'
import '@archwayai/ui/shell.css'
import '@archwayai/ui/styles.css'
import './parts.css'
import './studio.css'
import { Demo } from '../components/Demo.tsx'
import { StudioRoot } from '../workspace/StudioRoot.tsx'
import { StudioShell } from '../components/StudioShell.tsx'
import { THEME_INIT_SCRIPT } from '../kb/theme.ts'

export const metadata: Metadata = {
  title: 'Archway Knowledge Studio',
  description: 'Browse, debug retrieval, run hygiene queues and safely edit archway.kb.v1 knowledge.',
}

export const viewport: Viewport = { width: 'device-width', initialScale: 1 }

// Every screen reads the URL (filters, tabs, pod scope) on the client; nothing here is static.
export const dynamic = 'force-dynamic'

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-ds-theme="archway" data-ds-surface="app" suppressHydrationWarning>
      <head>
        {/* Sets data-ds-mode before first paint so a dark preference never flashes light. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <StudioRoot>
          <Demo value={process.env.KB_STUDIO_DEMO === '1'}>
            <StudioShell>{children}</StudioShell>
          </Demo>
        </StudioRoot>
      </body>
    </html>
  )
}
