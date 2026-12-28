'use client'

import { Search } from 'lucide-react'
import { useId, useMemo, useState, type KeyboardEvent } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui'
import { podOf } from '../kb/paths.ts'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { parseQuery, rankDocs } from '../kb/search-rank.ts'

/**
 * Pick one document by title, alias or URI with the palette's local ranker. A combobox: arrow keys
 * move through the matches, Enter picks, Escape clears.
 */
export function DocPicker({ podLabel, suggestions, rows, value, onPick, label, placeholder, testId }: { podLabel: (slug: string) => string; suggestions?: readonly KbDocIndexRow[]; rows: readonly KbDocIndexRow[]; value: string | null; onPick: (uri: string) => void; label: string; placeholder?: string; testId?: string }) {
  const id = useId()
  const current = useMemo(() => (value ? rows.find((r) => r.uri === value) : undefined), [rows, value])
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const hits = useMemo(() => {
    if (!open) return []
    return text.trim() ? rankDocs(rows, parseQuery(text), { limit: 8 }) : suggestions?.map(row => ({ row })) ?? []
  }, [rows, suggestions, text, open])

  const pick = (uri: string) => {
    setActive(0)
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
      setActive(0)
      setOpen(false)
    }
  }
  return (
    <Popover open={open} onOpenChange={next => {
      setOpen(next)
      setActive(0)
      setText('')
    }}>
      <PopoverTrigger asChild>
        <button type="button" className="ks-picker ks-btn" data-testid={testId && `${testId}-trigger`}>
          <span className="ks-picker__label">{label}</span>
          <span className="ks-picker__title">{current?.document.title ?? placeholder ?? 'Find a document'}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="ks-picker__menu" aria-label={label} data-testid={testId}>
        <div className="ks-tree-search"><Search size={15} aria-hidden /><input
          id={`${id}-input`}
          className="ks-input ks-picker__input"
          role="combobox"
          aria-expanded={hits.length > 0}
          aria-controls={`${id}-list`}
          aria-activedescendant={hits[active] ? `${id}-${active}` : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          value={text}
          aria-label={label}
          placeholder="Search documents"
          onChange={(e) => {
            setText(e.target.value)
            setActive(0)
            setOpen(true)
          }}
          onKeyDown={onKey}
          data-testid={testId ? `${testId}-input` : undefined}
        /></div>
        {hits.length > 0 ? (
          <ul id={`${id}-list`} className="ks-picker__list" role="listbox" aria-label={label}>
            {hits.map((h, i) => (
              <li
                key={h.row.uri}
                id={`${id}-${i}`}
                role="option"
                aria-selected={i === active}
                className="ks-picker__option"
                onClick={() => pick(h.row.uri)}
                data-testid={testId ? `${testId}-option` : undefined}
              >
                <span className="ks-picker__title">{h.row.document.title}</span>
                <span className="ks-dim ks-picker__uri">{podLabel(podOf(h.row.uri))} · {h.row.document.lifecycle === 'superseded' ? 'Replaced' : h.row.document.lane === 'law' ? 'Rule' : 'Evidence'}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
