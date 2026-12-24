'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import type { ReactNode } from 'react'
import { ArchwayMark } from '@archwayai/ui/brand'

const NAV = [
  { href: '/', prefix: '', label: 'Reader', match: (p: string) => p === '/' || p.startsWith('/doc/') || p.startsWith('/edit/') },
  { href: '/graph', prefix: '', label: 'Graph', match: (p: string) => p.startsWith('/graph') },
  { href: '/proposals', prefix: '', label: 'Proposals', match: (p: string) => p.startsWith('/proposals') },
  { href: '/pods', prefix: '', label: 'Pods', match: (p: string) => p.startsWith('/pods') },
  { href: '/bases', prefix: 'Governance ', label: 'Bases', match: (p: string) => p.startsWith('/bases') },
  { href: '/debug', prefix: 'Retrieval ', label: 'Debugger', match: (p: string) => p.startsWith('/debug') },
] as const

/** Standalone chrome only. Console mounts <KnowledgeStudioWorkspace /> without it. */
export function StudioShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? '/'
  return (
    <div className="ks-app">
      <header className="ks-header">
        <Link href="/" className="ks-brand" aria-label="Archway Knowledge Studio home">
          <ArchwayMark aria-hidden="true" className="ks-brand__mark" />
          <span className="ks-brand__name">Archway Knowledge Studio</span>
        </Link>
        <nav className="ks-nav" aria-label="Studio">
          {NAV.map((item) => (
            <Link key={item.href} href={item.href} className="ks-nav__link" aria-current={item.match(pathname) ? 'page' : undefined}>
              {item.prefix ? <span className="ks-nav__prefix">{item.prefix}</span> : null}
              {item.label}
            </Link>
          ))}
        </nav>
      </header>
      <div className="ks-body">{children}</div>
    </div>
  )
}
