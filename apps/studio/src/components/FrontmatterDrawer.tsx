'use client'
import { DateField } from './DateField.tsx'

import { Disclosure } from '@archwayai/ui/ui'
import { Button, Input, SelectField, SidePanel, Textarea } from '@archwayai/ui/ui'
import { visibility, validity } from '../kb/document-facts.ts'
import { useDocIndex } from '../kb/context.tsx'
import { useState } from 'react'
import { CLEARANCES, LIFECYCLES } from '@archwayai/kb-contract'
import { DRAWER_FIELDS, readDrawerFields, writeDrawerFields, type DrawerField, type DrawerValues } from '../kb/frontmatter-fields.ts'
import { TEMPLATE_TYPES } from '../kb/templates.ts'

const LABEL: Record<DrawerField, string> = {
  title: 'Title',
  type: 'Type',
  lifecycle: 'Status',
  clearance: 'Access level',
  scope: 'Audience',
  authority: 'Owner',
  answers: 'Questions it answers',
  valid_from: 'In force since',
  valid_until: 'Ends',
  supersedes: 'Replaces',
}

const HINT: Partial<Record<DrawerField, string>> = {
  scope: 'Everyone, a team or one person',
  valid_from: 'ISO date-time, e.g. 2026-12-01T00:00:00Z',
  valid_until: 'ISO date-time, after valid from',
}

/**
 * A side drawer over the frontmatter's common keys. The raw Markdown stays the source of truth: the
 * drawer parses the YAML when it mounts and writes changed keys back through `onApply`. Render it only while open.
 */
export function FrontmatterDrawer({
  text,
  collection,
  current,
  onClose,
  onApply,
}: {
  current?: { scope: string; clearance: string } | undefined
  collection?: string | undefined
  text: string
  onClose: () => void
  onApply: (next: string) => void
}) {
  // Mounted only while open, so the text is read once per opening and typing behind it never resets the form.
  const index = useDocIndex()
  const [read, setRead] = useState(() => readDrawerFields(text))
  const [values, setValues] = useState<DrawerValues | null>(() =>
    read.ok ? read.values : read.reason === 'missing' ? (Object.fromEntries(DRAWER_FIELDS.map((k) => [k, ''])) as DrawerValues) : null
  )
  const [initialValues, setInitialValues] = useState(values)
  const close = () => {
    const dirty = DRAWER_FIELDS.some((key) => values?.[key] !== initialValues?.[key])
    if (!dirty || window.confirm('Discard unapplied changes to Details?')) onClose()
  }
  const [now] = useState(() => Date.now())
  const dates = validity(values?.valid_from || null, values?.valid_until || null, now)
  const labels = { ...LABEL, valid_from: dates.start, valid_until: dates.end === 'Until' ? LABEL.valid_until : dates.end }
  const access = {
    scope: values?.scope || (!initialValues?.scope && current?.scope) || '',
    clearance: values?.clearance || (!initialValues?.clearance && current?.clearance) || '',
  }
  const [custom, setCustom] = useState(false)
  const [original, setOriginal] = useState(text)
  const changed = text !== original
  const problem = changed
    ? 'The text changed while Details was open. Reload details before applying changes.'
    : read.ok
      ? null
      : read.reason === 'missing'
        ? 'This document has no frontmatter yet. Applying adds one.'
        : read.line ? `Fix line ${read.line} in the Markdown` : 'Fix the file details in the Markdown'

  const set = (k: DrawerField, v: string) => setValues((prev) => (prev ? { ...prev, [k]: v } : prev))
  const apply = () => {
    if (!values || changed) return
    if (!read.ok || DRAWER_FIELDS.some((k) => values[k] !== initialValues?.[k])) onApply(writeDrawerFields(text, values))
    onClose()
  }

  return (
    <SidePanel
      title="Details"
      onClose={close}
      footer={
        <div className="flex gap-2">
          <Button variant={values && !changed ? 'ink' : 'secondary'} onClick={apply} disabled={!values || changed} data-testid="fm-apply">
            Apply
          </Button>
          <Button onClick={close}>Cancel</Button>
        </div>
      }
    >
      <form
        className="ks-fmdrawer__body"
        data-testid="frontmatter-drawer"
        onSubmit={(e) => {
          e.preventDefault()
          apply()
        }}
      >
        {problem ? (
          <p className="ks-notice ks-details-problem" data-tone={!changed && !read.ok && read.reason !== 'missing' ? 'danger' : 'warning'} role="status">
            {problem}
            {changed && <button type="button" className="ks-btn" onClick={() => {
              const dirty = DRAWER_FIELDS.some(key => values?.[key] !== initialValues?.[key])
              if (dirty && !window.confirm('Discard unapplied changes to Details?')) return
              const next = readDrawerFields(text)
              const fields = next.ok ? next.values : next.reason === 'missing'
                ? (Object.fromEntries(DRAWER_FIELDS.map(key => [key, ''])) as DrawerValues) : null
              setRead(next)
              setOriginal(text)
              setValues(fields)
              setInitialValues(fields)
            }}>Reload details</button>}
          </p>
        ) : null}
        {values && (
          <div>
            <strong>Who can see it</strong>
            <p className="ks-muted">{visibility(access, collection)}</p>
            {dates.note && <p>{dates.note}</p>}
          </div>
        )}
        {values
          ? DRAWER_FIELDS.map((k) => (
              <label key={k} className="ks-field">
                <span>
                  {labels[k]}
                </span>
                {k === 'type' ? <>
                  <SelectField aria-label="Type" value={custom ? '__custom' : values.type || '*'}
                    onValueChange={value => { setCustom(value === '__custom'); if (value !== '__custom') set('type', value === '*' ? '' : value) }}
                    options={[{ value: '*', label: 'Default' }, ...[...new Set([...TEMPLATE_TYPES, values.type])].filter(t => t && t !== 'default').map(value => ({value, label: value.charAt(0).toUpperCase() + value.slice(1)})), { value:'__custom', label:'Custom…' }]} />
                  {custom && <Input aria-label="Custom type" value={values.type} onChange={e => set('type', e.target.value)} />}
                </> : k === 'answers' ? (
                  <Textarea data-testid="fm-answers" rows={3} placeholder="One question per line" value={values.answers} onChange={e => set(k, e.target.value)} />
                ) : k === 'supersedes' ? (
                  <SelectField
                    aria-label={labels[k]}
                    value={values[k] || '*'}
                    onValueChange={(v) => set(k, v === '*' ? '' : v)}
                    options={[
                      { value: '*', label: 'None' },
                      ...(values[k] && !index.data?.byId.has(values[k]) ? [{ value: values[k], label: 'Outside your view' }] : []),
                      ...(index.data?.rows ?? []).map((row) => ({ value: row.document.id, label: row.document.title })),
                    ]}
                  />
                ) : (k === 'valid_from' || k === 'valid_until') && (!values[k] || Number.isFinite(Date.parse(values[k]))) ? (
                  <span className="ks-editor__row">
                    <DateField placeholder={k === 'valid_until' ? 'No end date' : 'No start date'}
                      aria-label={labels[k] + ' UTC'}
                      value={values[k] ? new Date(values[k]).toISOString().slice(0, 10) : ''}
                      onChange={e => {
                        const time = values[k] ? new Date(values[k]).toISOString().slice(10) : 'T00:00:00Z'
                        set(k, e.target.value ? e.target.value + time : '')
                      }}
                    />
                  </span>
                ) : k === 'lifecycle' || k === 'clearance' ? (
                  <SelectField
                    aria-label={labels[k]}
                    value={values[k] || '*'}
                    onValueChange={(v) => set(k, v === '*' ? '' : v)}
                    options={[
                      { value: '*', label: 'Default' },
                      ...(k === 'lifecycle' ? LIFECYCLES : CLEARANCES).map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1) })),
                    ]}
                  />
                ) : (
                  <Input
                    value={values[k]}
                    onChange={(e) => set(k, e.target.value)}
                    placeholder={HINT[k]}
                    data-testid={`fm-${k}`}
                  />
                )}
              </label>
            ))
          : null}
        {values && <>
          <p className="ks-dim ks-fmdrawer__note">Apply updates the details in your draft. Clearing Questions leaves an empty list. Clearing another field removes its key. Other keys, the body and the Markdown stay as written.</p>
          <Disclosure summary="For developers">
            Use company, team:&lt;id&gt; or personal:&lt;id&gt; for Audience. Scope · {access.scope || 'Not known'} · Clearance · {access.clearance || 'Not known'}
            {(['valid_from', 'valid_until'] as const).map(k => values[k] && Number.isFinite(Date.parse(values[k])) && (
              <label key={k} className="ks-field">
                {labels[k]} time (UTC)
                <Input type="time" step="any" value={new Date(values[k]).toISOString().slice(11, -1)}
                  onChange={e => {
                    if (e.target.value) set(k, new Date(new Date(values[k]).toISOString().slice(0, 11) + e.target.value + 'Z').toISOString())
                  }}
                />
              </label>
            ))}
          </Disclosure>
        </>}
        {!read.ok && read.reason === 'yaml' && read.message && <Disclosure summary="For developers">{read.message}</Disclosure>}
      </form>
    </SidePanel>
  )
}
