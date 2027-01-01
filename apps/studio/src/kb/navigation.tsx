'use client'

import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { createContext, useContext, useMemo, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from 'react'

export type NavigateOptions = { replace?: boolean }
export type HostNavigate = (path: string, opts?: NavigateOptions) => void

interface StudioNavigation {
  /** The current path relative to the Studio mount, e.g. `/doc/acme/law/x.md`. */
  pathname: string
  search: URLSearchParams
  /** Navigates to a Studio-relative path (with an optional query or hash). */
  navigate: HostNavigate
  /** Builds the browser href for a Studio-relative path. */
  href: (path: string) => string
  /** 'host': an embedding host owns routing and gets every navigation through its callback. */
  mode: 'next' | 'host'
}

const NavigationContext = createContext<StudioNavigation | null>(null)

/**
 * Query-only updates (filters, scope) go through the History API: the App Router keeps
 * useSearchParams in sync with it and skips a server round trip.
 */
function replaceUrl(url: string, router: ReturnType<typeof useRouter>) {
  // Native replacement preserves Next's saved search, including a legacy question.
  if (new URLSearchParams(window.location.search).has('q')) router.replace(url, { scroll: false })
  else window.history.replaceState(null, '', url)
}

const joinBase = (base: string) => {
  const b = base.replace(/\/+$/, '')
  return (path: string) => `${b}${path.startsWith('/') ? path : `/${path}`}`
}

/** Standalone Studio: the Next App Router owns the URL. */
export function NextNavigation({ linkBase = '', children }: { linkBase?: string; children: ReactNode }) {
  const pathname = usePathname() ?? '/'
  const params = useSearchParams()
  const router = useRouter()
  const query = params?.toString() ?? ''
  const value = useMemo<StudioNavigation>(() => {
    const href = joinBase(linkBase)
    const base = linkBase.replace(/\/+$/, '')
    return {
      pathname: base && pathname.startsWith(base) ? pathname.slice(base.length) || '/' : pathname,
      search: new URLSearchParams(query),
      href,
      mode: 'next',
      navigate: (path, opts) => (opts?.replace ? replaceUrl(href(path), router) : router.push(href(path))),
    }
  }, [pathname, query, router, linkBase])
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>
}

/** Embedded Studio: the host passes the current location and, optionally, a navigate callback. */
export function HostNavigation({
  pathname,
  search = '',
  navigate,
  linkBase = '',
  children,
}: {
  pathname: string
  search?: string
  navigate?: HostNavigate
  linkBase?: string
  children: ReactNode
}) {
  if (!navigate)
    return (
      <HostNextNavigation pathname={pathname} search={search} linkBase={linkBase}>
        {children}
      </HostNextNavigation>
    )
  return (
    <HostValue pathname={pathname} search={search} linkBase={linkBase} navigate={navigate}>
      {children}
    </HostValue>
  )
}

function HostValue({ pathname, search, navigate, linkBase, children }: { pathname: string; search: string; navigate: HostNavigate; linkBase: string; children: ReactNode }) {
  const value = useMemo<StudioNavigation>(() => {
    const href = joinBase(linkBase)
    return { pathname, search: new URLSearchParams(search), href, mode: 'host', navigate: (path, opts) => navigate(href(path), opts) }
  }, [pathname, search, navigate, linkBase])
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>
}

/** A Next.js host that did not pass navigate: route through its App Router, as Studio always has. */
function HostNextNavigation({ pathname, search, linkBase, children }: { pathname: string; search: string; linkBase: string; children: ReactNode }) {
  const router = useRouter()
  const value = useMemo<StudioNavigation>(() => {
    const href = joinBase(linkBase)
    return {
      pathname,
      search: new URLSearchParams(search),
      href,
      mode: 'next',
      navigate: (path, opts) => (opts?.replace ? replaceUrl(href(path), router) : router.push(href(path))),
    }
  }, [pathname, search, router, linkBase])
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>
}

const FALLBACK: StudioNavigation = { pathname: '/', search: new URLSearchParams(), navigate: () => {}, href: joinBase(''), mode: 'next' }

/** Outside a provider (unit tests that render one component) navigation is inert. */
export function useStudioNavigation(onFollow?: () => void): StudioNavigation {
  const nav = useContext(NavigationContext) ?? FALLBACK
  return useMemo(
    () => ({
      ...nav,
      navigate: (path: string, opts?: NavigateOptions) => {
        const go = () => {
          onFollow?.()
          nav.navigate(path, opts)
        }
        if (opts?.replace || typeof window === 'undefined' || window.dispatchEvent(new CustomEvent('knowledge-leave', { cancelable: true, detail: go }))) go()
      },
    }),
    [nav, onFollow]
  )
}

export function useStudioNavigate(): HostNavigate {
  return useStudioNavigation().navigate
}

export function useStudioLocation(): { pathname: string; search: URLSearchParams } {
  const { pathname, search } = useStudioNavigation()
  return { pathname, search }
}

const modified = (e: MouseEvent) => e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0

/**
 * Props for a plain anchor (an SVG `<a>`, say) to a Studio-relative path: the browser href gets the
 * link base once, and a plain click goes through `navigate`, which adds it itself.
 */
export function useStudioAnchor(): (path: string) => { href: string; onClick: (e: MouseEvent) => void } {
  const nav = useStudioNavigation()
  return (path) => ({
    href: nav.href(path),
    onClick: (e) => {
      if (e.defaultPrevented || modified(e)) return
      e.preventDefault()
      nav.navigate(path)
    },
  })
}

/** A link to a Studio path. Standalone it is next/link; embedded with a host navigate it calls the host. */
export function StudioLink({ href, onClick, onFollow, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & {
  href: string
  /** Only when this tab follows the link and any draft guard allows it. */
  onFollow?: () => void
  children?: ReactNode
}) {
  const nav = useStudioNavigation(onFollow)
  const full = nav.href(href)
  if (nav.mode === 'host') {
    return (
      <a
        {...rest}
        href={full}
        onClick={(e) => {
          onClick?.(e)
          if (e.defaultPrevented || modified(e)) return
          e.preventDefault()
          nav.navigate(href)
        }}
      >
        {children}
      </a>
    )
  }
  return (
    <Link
      {...rest}
      href={full}
      onClick={onClick}
      onNavigate={(event) => {
        event.preventDefault()
        nav.navigate(href)
      }}
    >
      {children}
    </Link>
  )
}

/** `path` with its query updated: null or '' removes a key. */
export function withQuery(pathname: string, search: URLSearchParams, patch: Record<string, string | null | undefined>): string {
  const next = new URLSearchParams(search)
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === '') next.delete(k)
    else next.set(k, v)
  }
  const qs = next.toString()
  return `${pathname}${qs ? `?${qs}` : ''}`
}
