import { GAP_ROUTE_MISSING, KbHttpError } from '../kb/client.ts'
import { KB_GAP_ROUTES, KB_STUDIO_EXTENSION_ROUTES } from '../kb/gaps.ts'

export function Loading({ label }: { label: string }) {
  return (
    <div className="ks-state" role="status" aria-live="polite">
      <span className="ks-spinner" aria-hidden="true" />
      {label}
    </div>
  )
}

/** Fixed, plain copy. A 404 on a draft or newer contract route explains the gap instead of failing silently. */
export function ErrorState({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  const isMissingRoute = error instanceof KbHttpError && error.code === GAP_ROUTE_MISSING
  const gap = isMissingRoute ? KB_GAP_ROUTES.find((r) => error.message === `${r.method} ${r.path}`) : undefined
  const ext = isMissingRoute ? KB_STUDIO_EXTENSION_ROUTES.find((r) => error.message === `${r.method} ${r.path}`) : undefined
  const route = gap ?? ext
  return (
    <div className="ks-state ks-state--error" role="alert">
      <strong>{route ? 'This server does not offer this route yet.' : "Couldn't reach the knowledge base."}</strong>
      <span className="ks-dim">
        {gap
          ? `${gap.method} ${gap.path} is a draft route, not part of archway.kb.v1.`
          : ext
            ? `${ext.method} ${ext.path} is not served by this older archway.kb.v1 backend.`
            : error instanceof KbHttpError
              ? `${error.code}: ${error.message}`
              : error.message}
      </span>
      {onRetry ? (
        <button type="button" className="ks-btn" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  )
}
