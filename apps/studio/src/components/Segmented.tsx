'use client'

export interface SegmentedOption<T extends string> {
  id: T
  label: string
}

/** A small exclusive choice (view, depth, grouping): pressed buttons in one group. */
export function Segmented<T extends string>({ options, value, onChange, label, testId }: { options: readonly SegmentedOption<T>[]; value: T; onChange: (id: T) => void; label: string; testId?: string }) {
  return (
    <div className="ks-segmented" role="group" aria-label={label} data-testid={testId}>
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={value === o.id} onClick={() => onChange(o.id)} data-testid={testId ? `${testId}-${o.id}` : undefined}>
          {o.label}
        </button>
      ))}
    </div>
  )
}
