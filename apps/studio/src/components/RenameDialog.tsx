'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useDocIndex, useKb } from '../kb/context.tsx'
import { findWikilinks } from '../kb/paths.ts'
import { dryRunRename, renameProposal, type RenamePlan } from '../kb/rename.ts'
import { Chip } from './Chips.tsx'

type OkPlan = Extract<RenamePlan, { ok: true }>
type Filed = { id: string; status: string }

/** Marks the wikilink targets in `line` that the rename changes, found by diffing against `other`. */
function Changed({ line, other }: { line: string; other: string }) {
  let start = 0
  while (start < line.length && line[start] === other[start]) start++
  let end = 0
  while (end < line.length - start && end < other.length - start && line[line.length - 1 - end] === other[other.length - 1 - end]) end++
  const stop = line.length - end
  const marks = findWikilinks(line).filter((l) => l.targetIndex <= stop && l.targetIndex + l.target.length >= start)
  const parts: ReactNode[] = []
  let at = 0
  for (const m of marks) {
    parts.push(line.slice(at, m.targetIndex), <mark key={m.targetIndex}>{m.target}</mark>)
    at = m.targetIndex + m.target.length
  }
  parts.push(line.slice(at))
  return <>{parts}</>
}

export function RenameDialog({ open, onClose, documentId, uri, currentText }: { open: boolean; onClose: () => void; documentId: string; uri: string; currentText: string }) {
  const { client } = useKb()
  const index = useDocIndex()
  const dialog = useRef<HTMLDialogElement>(null)
  const [target, setTarget] = useState(uri)
  const [busy, setBusy] = useState<'preview' | 'confirm' | null>(null)
  const [plan, setPlan] = useState<RenamePlan | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [filed, setFiled] = useState<Filed | null>(null)

  useEffect(() => {
    const el = dialog.current
    if (!el) return
    if (open && !el.open) {
      setTarget(uri)
      setPlan(null)
      setFailure(null)
      setFiled(null)
      el.showModal()
    }
    if (!open && el.open) el.close()
  }, [open, uri])

  const preview = async () => {
    if (index.status !== 'ready') return
    setBusy('preview')
    setFiled(null)
    setFailure(null)
    try {
      setPlan(await dryRunRename(client, { from: uri, to: target.trim(), documentId, knownUris: index.data.knownUris }))
    } catch (e) {
      setPlan(null)
      setFailure(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const confirm = async (ok: OkPlan) => {
    setBusy('confirm')
    setFailure(null)
    try {
      const out = await client.createProposal(renameProposal(ok, documentId, currentText))
      setFiled({ id: out.proposal_id, status: out.status })
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const groups = plan?.ok
    ? [...Map.groupBy(plan.links, (l) => l.uri).values()]
    : []

  return (
    <dialog ref={dialog} className="ks-rename" onClose={onClose} aria-labelledby="ks-rename-title">
      <div className="ks-rename__body">
        <h2 id="ks-rename-title" className="ks-card__title">
          Rename document
        </h2>
        <p className="ks-dim">
          Preview is a dry run and writes nothing. Confirming files a proposal; the engine applies the rename and every link rewrite atomically when it is accepted.
        </p>
        <label className="ks-editor__label" htmlFor="ks-rename-input">
          New URI
        </label>
        <input
          id="ks-rename-input"
          data-testid="rename-input"
          className="ks-input ks-editor__mono"
          value={target}
          onChange={(e) => {
            setTarget(e.target.value)
            setPlan(null)
            setFiled(null)
          }}
          spellCheck={false}
        />
        <div className="ks-editor__row">
          <button type="button" className="ks-btn" data-testid="rename-preview" onClick={preview} disabled={busy !== null || index.status !== 'ready' || target.trim() === ''}>
            {busy === 'preview' ? 'Planning…' : 'Preview (dry run)'}
          </button>
          <button type="button" className="ks-btn" onClick={onClose}>
            Close
          </button>
        </div>

        {failure ? (
          <div className="ks-banner ks-editor__fail" role="alert">
            {failure}
          </div>
        ) : null}

        {plan && !plan.ok ? (
          <div className="ks-banner ks-editor__fail" role="alert" data-testid="rename-error">
            {plan.error}
          </div>
        ) : null}

        {plan?.ok ? (
          <div className="ks-rename__plan">
            <p data-testid="rename-summary">
              <strong>
                {plan.rewrites} wikilinks in {plan.documents} documents · {plan.edges.length} typed edges
              </strong>
            </p>
            <p className="ks-dim" data-testid="rename-source" data-source={plan.source}>
              {plan.source === 'engine' ? 'Planned by the engine.' : 'Planned in Studio from contract reads. This server has no rename preview.'}
            </p>
            {groups.map((rows) => {
              const first = rows[0]
              if (!first) return null
              return (
                <section key={first.uri} className="ks-rename__group">
                  <h3 className="ks-rename__doc">{first.title}</h3>
                  <div className="ks-dim ks-editor__mono ks-editor__wrap">{first.uri}</div>
                  {rows.map((c, i) => (
                    <div key={`${c.section ?? ''}:${c.line}:${i}`} className="ks-rename__change" data-testid="rename-change" data-uri={c.uri}>
                      <div className="ks-dim">
                        {c.section === null ? 'Source file' : c.section || 'Top of document'} · line {c.line}
                      </div>
                      <pre className="ks-rename__line ks-rename__line--before">
                        <Changed line={c.before} other={c.after} />
                      </pre>
                      <pre className="ks-rename__line ks-rename__line--after">
                        <Changed line={c.after} other={c.before} />
                      </pre>
                    </div>
                  ))}
                </section>
              )
            })}
            <h3 className="ks-rename__doc">Inbound edges</h3>
            {plan.edges.length === 0 ? (
              <p className="ks-dim">No typed edges point here.</p>
            ) : (
              <ul className="ks-rename__edges">
                {plan.edges.map((e, i) => (
                  <li key={`${e.srcUri}:${e.kind}:${i}`}>
                    <Chip value={e.kind} />
                    <span className="ks-editor__mono ks-editor__wrap">{e.srcUri}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="ks-editor__row">
              <button type="button" className="ks-btn ks-btn--primary" data-testid="rename-confirm" onClick={() => confirm(plan)} disabled={busy !== null || filed !== null}>
                {busy === 'confirm' ? 'Filing…' : 'Confirm rename'}
              </button>
            </div>
            {filed ? (
              <div className="ks-banner" role="status" data-testid="rename-result">
                Filed proposal <span className="ks-editor__mono">{filed.id}</span> ({filed.status}). Nothing has been renamed yet.
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </dialog>
  )
}
