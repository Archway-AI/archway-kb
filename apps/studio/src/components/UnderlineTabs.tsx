import { useRef, type KeyboardEvent } from 'react'

export interface UnderlineTab<T extends string> {
  id: T
  label: string
  /** Shown after the label in tabular figures. Null shows a dash: the count is not known yet. */
  count?: number | null
  testId?: string
}

/** Console-style underline tabs with inline counts. Arrow keys move between tabs. */
export function UnderlineTabs<T extends string>({ tabs, value, onChange, label, idPrefix }: { tabs: readonly UnderlineTab<T>[]; value: T; onChange: (id: T) => void; label: string; idPrefix?: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const onKey = (e: KeyboardEvent, i: number) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    if (!step && e.key !== 'Home' && e.key !== 'End') return
    e.preventDefault()
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + step + tabs.length) % tabs.length
    const tab = tabs[next]
    if (!tab) return
    refs.current[next]?.focus()
    onChange(tab.id)
  }
  return (
    <div className="ks-utabs" role="tablist" aria-label={label}>
      {tabs.map((t, i) => (
        <button
          key={t.id}
          ref={(el) => {
            refs.current[i] = el
          }}
          id={idPrefix ? `${idPrefix}-${t.id}` : undefined}
          type="button"
          role="tab"
          className="ks-utab"
          aria-selected={value === t.id}
          tabIndex={value === t.id ? 0 : -1}
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => onKey(e, i)}
          data-testid={t.testId}
        >
          <span>{t.label}</span>
          {t.count !== undefined ? (
            <span className="ks-utab__count" data-metric>
              {t.count === null ? '—' : t.count.toLocaleString()}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  )
}
