'use client'

import { useId, useMemo, useState, type KeyboardEvent } from 'react'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { parseQuery, rankDocs } from '../kb/search-rank.ts'

/**
 * Pick one document by title, alias or URI with the palette's local ranker. A combobox: arrow keys
 * move through the matches, Enter picks, Escape clears.
 */
export function DocPicker({ rows, value, onPick, label, placeholder, testId }: { rows: readonly KbDocIndexRow[]; value: string | null; onPick: (uri: string) => void; label: string; placeholder?: string; testId?: string }) {
  const id = useId()
  const current = useMemo(() => (value ? rows.find((r) => r.uri === value) : undefined), [rows, value])
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const hits = useMemo(() => (open ? rankDocs(rows, parseQuery(text), { limit: 8 }) : []), [rows, text, open])

  const pick = (uri: string) => {
    onPick(uri)
    setText('')
    setOpen(false)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setOpen(true)
      setActive((a) => (hits.length === 0 ? 0 : (a + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length))
    } else if (e.key === 'Enter') {
      const hit = hits[active]
      if (hit) {
        e.preventDefault()
        pick(hit.row.uri)
      }
    } else if (e.key === 'Escape') {
      setText('')
      setOpen(false)
    }
  }
  return (
    <div className="ks-picker" data-testid={testId}>
      <label className="ks-picker__label" htmlFor={`${id}-input`}>
        {label}
      </label>
      <input
        id={`${id}-input`}
        className="ks-input ks-picker__input"
        role="combobox"
        aria-expanded={hits.length > 0}
        aria-controls={`${id}-list`}
        aria-activedescendant={hits[active] ? `${id}-${active}` : undefined}
        aria-autocomplete="list"
        autoComplete="off"
        value={text}
        placeholder={current?.document.title ?? placeholder ?? 'Find a document'}
        onChange={(e) => {
          setText(e.target.value)
          setActive(0)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={onKey}
        data-testid={testId ? `${testId}-input` : undefined}
      />
      {hits.length > 0 ? (
        <ul id={`${id}-list`} className="ks-picker__list" role="listbox" aria-label={label}>
          {hits.map((h, i) => (
            <li
              key={h.row.uri}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === active}
              className="ks-picker__option"
              onMouseDown={(e) => {
                e.preventDefault()
                pick(h.row.uri)
              }}
              data-testid={testId ? `${testId}-option` : undefined}
            >
              <span className="ks-picker__title">{h.row.document.title}</span>
              <span className="ks-mono ks-dim ks-picker__uri">{h.row.uri}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
