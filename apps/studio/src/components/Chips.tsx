import { Badge } from '@archwayai/ui/ui'
import type { ReactNode } from 'react'
import { Lock } from 'lucide-react'

export type ChipTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info'

export function Chip({ label, value, tone = 'neutral', title }: { label?: string; value: ReactNode; tone?: ChipTone; title?: string }) {
  return (
    <Badge tone={tone === 'danger' ? 'bad' : tone === 'warning' ? 'warn' : tone === 'success' ? 'ok' : tone} title={title}>
      {label && <span>{label} </span>}
      {value}
    </Badge>
  )
}

export type DotTone = 'accent' | 'info' | 'warning' | 'muted'

const LIFECYCLE_DOT: Record<string, DotTone> = {
  active: 'accent',
  draft: 'info',
  proposed: 'info',
  superseded: 'warning',
  retired: 'muted',
}

/** Lifecycle as a 6px dot and plain text: status reads at a glance without a filled pill. */
export function LifecycleChip({ lifecycle, withLabel = false }: { lifecycle: string; withLabel?: boolean }) {
  return (
    <Badge data-dot={LIFECYCLE_DOT[lifecycle] ?? 'muted'} data-lifecycle={lifecycle} tone={lifecycle === 'active' ? 'ok' : lifecycle === 'superseded' ? 'warn' : 'idle'}>
      {withLabel ? <span className="ks-visually-hidden">lifecycle: </span> : null}
      {lifecycle === 'superseded' ? 'Replaced' : lifecycle.charAt(0).toUpperCase() + lifecycle.slice(1)}
    </Badge>
  )
}

/**
 * Clearance above `general`, in one monochrome style: a lock and the word. No traffic-light colour,
 * because sensitivity is not a warning. `general` renders nothing.
 */
export function LockChip({ clearance }: { clearance: string }) {
  if (clearance === 'general') return null
  return (
    <span className="ks-lock" data-clearance={clearance} title="Sensitivity (archway.kb.v1 clearance)">
      <Lock aria-hidden="true" className="ks-lock__icon" size={12} strokeWidth={2} />
      <span>{clearance.charAt(0).toUpperCase() + clearance.slice(1)}</span>
    </span>
  )
}

/** A pod attached read-only, in the same monochrome lock style as clearance: a fact, not a warning. */
export function ReadOnlyChip() {
  return (
    <span className="ks-lock" data-testid="read-only" title="Proposals and renames that would write here are refused">
      <Lock aria-hidden="true" className="ks-lock__icon" size={12} strokeWidth={2} />
      <span>Read only</span>
    </span>
  )
}
