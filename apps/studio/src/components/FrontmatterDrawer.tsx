'use client'

import { useEffect, useRef, useState } from 'react'
import { CLEARANCES, LIFECYCLES } from '@archwayai/kb-contract'
import { DRAWER_FIELDS, readDrawerFields, writeDrawerFields, type DrawerField, type DrawerValues } from '../kb/frontmatter-fields.ts'
import { TEMPLATE_TYPES } from '../kb/templates.ts'

const LABEL: Record<DrawerField, string> = {
  title: 'Title',
  type: 'Type',
  lifecycle: 'Lifecycle',
  clearance: 'Clearance',
  scope: 'Scope',
  valid_from: 'Valid from',
  valid_until: 'Valid until',
  supersedes: 'Supersedes (document id)',
}

const HINT: Partial<Record<DrawerField, string>> = {
  scope: 'company, team:<id> or personal:<id>',
  valid_from: 'ISO date-time, e.g. 2026-12-01T00:00:00Z',
  valid_until: 'ISO date-time, after valid from',
}

/**
 * A side drawer over the frontmatter's common keys. The raw Markdown stays the source of truth: the
 * drawer parses the YAML when it mounts and writes changed keys back through `onApply`. Render it only while open.
 */
export function FrontmatterDrawer({ text, onClose, onApply }: { text: string; onClose: () => void; onApply: (next: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  // Mounted only while open, so the text is read once per opening and typing behind it never resets the form.
  const [read] = useState(() => readDrawerFields(text))
  const [values, setValues] = useState<DrawerValues | null>(() => (read.ok ? read.values : read.reason === 'missing' ? (Object.fromEntries(DRAWER_FIELDS.map((k) => [k, ''])) as DrawerValues) : null))
  const problem = read.ok ? null : read.reason === 'missing' ? 'This document has no frontmatter yet. Applying adds one.' : 'The frontmatter YAML does not parse. Fix it in the editor first.'

  useEffect(() => {
    const el = dialog.current
    if (el && !el.open) el.showModal()
    return () => {
      if (el?.open) el.close()
    }
  }, [])

  const set = (k: DrawerField, v: string) => setValues((prev) => (prev ? { ...prev, [k]: v } : prev))
  const apply = () => {
    if (!values) return
    onApply(writeDrawerFields(text, values))
    onClose()
  }

  return (
    <dialog ref={dialog} className="ks-fmdrawer" aria-labelledby="ks-fmdrawer-title" onClose={onClose} data-testid="frontmatter-drawer">
      <form
        method="dialog"
        className="ks-fmdrawer__body"
        onSubmit={(e) => {
          e.preventDefault()
          apply()
        }}
      >
        <h2 id="ks-fmdrawer-title" className="ks-section-label">
          Frontmatter
        </h2>
        {problem ? (
          <p className="ks-notice" role="status">
            {problem}
          </p>
        ) : null}
        {values
          ? DRAWER_FIELDS.map((k) => (
              <label key={k} className="ks-field">
                <span>{LABEL[k]}</span>
                {k === 'lifecycle' || k === 'clearance' ? (
                  <select className="ks-select" value={values[k]} onChange={(e) => set(k, e.target.value)} data-testid={`fm-${k}`}>
                    <option value="">(default)</option>
                    {(k === 'lifecycle' ? LIFECYCLES : CLEARANCES).map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="ks-input"
                    value={values[k]}
                    onChange={(e) => set(k, e.target.value)}
                    list={k === 'type' ? 'ks-fm-types' : undefined}
                    placeholder={HINT[k]}
                    data-testid={`fm-${k}`}
                    autoFocus={k === 'title'}
                  />
                )}
              </label>
            ))
          : null}
        <datalist id="ks-fm-types">
          {TEMPLATE_TYPES.filter((t) => t !== 'default').map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
        <p className="ks-dim ks-fmdrawer__note">Emptying a field removes its key. Other keys, the body and the Markdown stay as written.</p>
        <div className="ks-editor__row">
          <button type="submit" className="ks-btn ks-btn--primary" disabled={!values} data-testid="fm-apply">
            Apply to Markdown
          </button>
          <button type="button" className="ks-btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  )
}
