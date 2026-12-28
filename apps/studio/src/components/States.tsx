import { LockKeyhole, TriangleAlert } from 'lucide-react'
import { Disclosure, EmptyState } from '@archwayai/ui/ui'
import { useEffect, useState } from 'react'
import { ZodError } from 'zod'
import { DataTable } from '@archwayai/ui/ui'
import { GAP_ROUTE_MISSING, KbHttpError } from '../kb/client.ts'
import { KB_GAP_ROUTES, KB_STUDIO_EXTENSION_ROUTES } from '../kb/gaps.ts'

export function SlowRead({ onRetry }: { onRetry: () => void }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 4500)
    return () => window.clearTimeout(timer)
  }, [])
  return slow ? (
    <p role="status">Still loading. <button type="button" className="ks-btn" onClick={onRetry}>Try again</button></p>
  ) : null
}

export function IndexLoading({ label, onRetry, rows }: { rows?: number; label: string; onRetry?: () => void }) {
  return <>
    {onRetry && <SlowRead onRetry={onRetry} />}
    {rows ? <div data-slot="data-table" data-state="loading" role="status">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="aui-table__skeleton" aria-hidden><span /><span /><span /><span /></div>)}
    </div> : <DataTable label={label} columns={[{ id: 'title', label: 'Document', cell: () => null }]} rows={[]} rowId={() => ''} state="loading" />}
  </>
}

export const Loading = IndexLoading

export function failureReason(error: unknown): string {
  if (error instanceof ZodError) return 'The server returned data Knowledge could not read.'
  if (error instanceof KbHttpError) {
    if (error.code === GAP_ROUTE_MISSING) return 'This server does not offer this route yet.'
    if (error.status === 401) return 'This server needs an access key. Open Knowledge from Console or ask the person who runs Knowledge for access.'
    if (error.status === 403) {
      const reason = error.message.trim()
      return !reason || /^(forbidden|this principal may not do that)\.?$/i.test(reason)
        ? 'You do not have access. Ask an administrator for help.'
        : 'You do not have access. ' + reason
    }
    if (error.status === 404) return 'This item no longer exists.'
    if (error.status >= 400 && error.status < 500) return error.message.trim() || 'The server refused this request.'
  }
  return "Couldn't reach the knowledge base."
}

export function ErrorState({ error, onRetry, home, title, detail }: { detail?: string | undefined; title?: string; home?: boolean; error: Error; onRetry?: () => void }) {
  const access = home && error instanceof KbHttpError && (error.status === 401 || error.status === 403)
  const isMissingRoute = error instanceof KbHttpError && error.code === GAP_ROUTE_MISSING
  const gap = isMissingRoute ? KB_GAP_ROUTES.find((r) => error.message === `${r.method} ${r.path}`) : undefined
  const ext = isMissingRoute ? KB_STUDIO_EXTENSION_ROUTES.find((r) => error.message === `${r.method} ${r.path}`) : undefined
  const correction = error instanceof ZodError || (error instanceof KbHttpError && error.status < 500)
  const reason = failureReason(error)
  const denied = access && error.status === 403
  const keyDenied = denied && /key/i.test(error.message)
  const technical = (correction || isMissingRoute) && !access && <Disclosure className="ks-dim" style={{ minWidth: 0, overflowWrap: 'anywhere' }} summary="For developers">
        {gap
          ? `${gap.method} ${gap.path} is a draft route, not part of archway.kb.v1.`
          : ext
            ? `${ext.method} ${ext.path} is not served by this older archway.kb.v1 backend.`
            : error instanceof KbHttpError
              ? `${error.code}: ${error.message}`
              : error.message}
      </Disclosure>
  if (home) {
    const message = denied ? keyDenied ? 'You do not have access' : 'You do not have access to Knowledge'
      : access ? 'This server needs an access key' : title ?? reason
    const description = access ? <>
      {denied ? keyDenied ? 'This access key cannot read Knowledge.' : 'Ask your workspace administrator for access.'
        : 'Open Knowledge from Console or ask the person who runs Knowledge for access.'}
      {denied && error.message && !/^(Request unavailable|forbidden|This access key cannot read Knowledge\.?)$/i.test(error.message) && ' ' + error.message}
    </> : correction ? reason : 'Knowledge did not return the document list.'
    return <EmptyState role="alert" title={message} description={description}
      icon={access ? <LockKeyhole /> : <TriangleAlert />}
      {...(onRetry && (access ? { secondaryLabel: 'Try again', onSecondary: onRetry } : { primaryLabel: 'Try again', onPrimary: onRetry }))}>
      {technical}
    </EmptyState>
  }
  return (
    <div className="ks-state ks-state--error" role="alert">
      <TriangleAlert aria-hidden size={16} />
      <strong>{title ?? reason}</strong>
      {detail && <span className="ks-muted">{detail}</span>}
      {title && correction && <span>{reason}</span>}
      {technical}
      {onRetry ? (
        <button type="button" className="ks-btn" onClick={onRetry}>
          Try again
        </button>
      ) : null}

    </div>
  )
}
