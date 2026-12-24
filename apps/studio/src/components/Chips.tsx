import type { ReactNode } from 'react'

export type ChipTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info'

export function Chip({ label, value, tone = 'neutral', title }: { label?: string; value: ReactNode; tone?: ChipTone; title?: string }) {
  return (
    <span className="ks-chip" data-tone={tone} title={title}>
      {label ? <span className="ks-chip__label">{label}</span> : null}
      <span className="ks-chip__value">{value}</span>
    </span>
  )
}

const LIFECYCLE_TONE: Record<string, ChipTone> = {
  active: 'success',
  draft: 'info',
  proposed: 'info',
  superseded: 'warning',
  retired: 'neutral',
}

export function LifecycleChip({ lifecycle, withLabel = false }: { lifecycle: string; withLabel?: boolean }) {
  return <Chip label={withLabel ? 'lifecycle' : undefined} value={lifecycle} tone={LIFECYCLE_TONE[lifecycle] ?? 'neutral'} />
}

const CLEARANCE_TONE: Record<string, ChipTone> = { general: 'neutral', confidential: 'warning', restricted: 'danger' }

export function ClearanceChip({ clearance, withLabel = false }: { clearance: string; withLabel?: boolean }) {
  return <Chip label={withLabel ? 'clearance' : undefined} value={clearance} tone={CLEARANCE_TONE[clearance] ?? 'neutral'} title="Sensitivity (archway.kb.v1 clearance)" />
}
