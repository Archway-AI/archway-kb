'use client'

import { Disclosure, DialogFooter } from '@archwayai/ui/ui'
import { useEffect, useRef, useState } from 'react'
import { useDocIndex, useKb } from '../kb/context.tsx'
import { documentName, podOf, readablePath } from '../kb/paths.ts'
import { dryRunRename, rewriteLine, renameProposal, type RenamePlan } from '../kb/rename.ts'
import { ErrorState } from './States.tsx'

type OkPlan = Extract<RenamePlan, { ok: true }>
type Filed = { id: string; status: string }

function address(uri: string, input: string) {
  const path = input.trim()
  if (path.startsWith('pod://')) return path
  const [kind, ...parts] = path.split(/\s*\/\s*/)
  const lane = kind?.toLowerCase() === 'rules' ? 'law' : kind?.toLowerCase()
  return `pod://${podOf(uri)}/${lane}/${parts.join('/').replace(/\.md$/, '')}.md`
}

function excerpt(line: string) {
  return line.replace(/^\s*-?\s*to:\s*/, 'Links to ')
    .replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, (_, target: string) => documentName(target))
    .replace(/pod:\/\/[^\s"']+/g, documentName)
}

export function RenameDialog({ open, onClose, documentId, uri, currentText }: { open: boolean; onClose: () => void; documentId: string; uri: string; currentText: string }) {
  const { client } = useKb()
  const index = useDocIndex()
  const dialog = useRef<HTMLDialogElement>(null)
  const [target, setTarget] = useState(readablePath(uri))
  const [busy, setBusy] = useState<'preview' | 'confirm' | null>(null)
  const [plan, setPlan] = useState<RenamePlan | null>(null)
  const [failure, setFailure] = useState<Error | null>(null)
  const [filed, setFiled] = useState<Filed | null>(null)

  useEffect(() => {
    const el = dialog.current
    if (!el) return
    if (open && !el.open) {
      setTarget(readablePath(uri))
      setPlan(null)
      setFailure(null)
      setFiled(null)
      el.showModal()
    }
    if (!open && el.open) el.close()
  }, [open, uri])

  const preview = async () => {
    setSections(new Map())
    if (index.status !== 'ready') return
    setBusy('preview')
    setFiled(null)
    setFailure(null)
    try {
      setPlan(await dryRunRename(client, { from: uri, to: address(uri, target), documentId, knownUris: index.data.knownUris }))
    } catch (e) {
      setPlan(null)
      setFailure(e instanceof Error ? e : new Error(String(e)))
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
      setFailure(e instanceof Error ? e : new Error(String(e)))
    } finally {
      setBusy(null)
    }
  }

  const [sections, setSections] = useState<Map<string, string[]>>(new Map())
  useEffect(() => {
    if (!open || !plan?.ok || plan.source !== 'engine' || !index.data) return
    const docs = index.data
    let stale = false
    async function loadSections(uris: Set<string>) {
      const headings = new Map<string, string[]>()
      for (const source of uris) {
        if (stale) return
        const id = docs.byUri.get(source)?.document.id
        if (!id) continue
        const raw = await client.readDocRaw(id).catch(() => null)
        if (raw?.uri === source) headings.set(source, raw.markdown.split('\n'))
      }
      if (!stale) setSections(headings)
    }
    void loadSections(new Set(plan.links.map(link => link.uri)))
    return () => { stale = true }
  }, [plan, open, client, index.data])

  const taken = plan?.ok === false && plan.error.includes('already exists')
  const previewButton = (
    <button type="button" className={plan?.ok || taken || index.status !== "ready" || !target.trim() ? 'ks-btn' : 'ks-btn ks-btn--primary'} data-testid="rename-preview"
      onClick={preview} disabled={busy !== null || index.status !== 'ready' || target.trim() === '' || taken}>
      {busy === 'preview' ? 'Planning…' : 'Preview links'}
    </button>
  )
  const groups = plan?.ok
    ? [...Map.groupBy(plan.links, (l) => l.uri).values()]
    : []

  return (
    <dialog ref={dialog} className="ks-rename" onClose={onClose} aria-labelledby="ks-rename-title">
      <div className="ks-rename__body">
        <h2 id="ks-rename-title" className="ks-rename__title">
          Rename document
        </h2>
        {!plan?.ok && <p className="ks-muted">Preview links before sending for review.</p>}
        <label className="ks-editor__label" htmlFor="ks-rename-input">
          New name and folder
        </label>
        <input
          id="ks-rename-input"
          data-testid="rename-input"
          aria-invalid={plan?.ok === false}
          aria-describedby={plan?.ok === false ? 'rename-error' : undefined}
          className="ks-input"
          disabled={busy !== null}
          value={target.startsWith('pod://') ? readablePath(target) : target}
          onChange={(e) => {
            setTarget(e.target.value)
            setFailure(null)
            setPlan(null)
            setFiled(null)
          }}
          spellCheck={false}
        />
        {plan && !plan.ok ? (
          <div className="ks-field-error" role="alert" id="rename-error" data-testid="rename-error">
            {/already exists/.test(plan.error) ? 'A document already uses this address.' : plan.error.startsWith('Use pod:') ? 'Use Rules or Evidence, then a folder and a lowercase name separated by slashes.' :
              plan.error.replaceAll('URI', 'address').replaceAll('pods', 'collections').replaceAll('pod', 'collection')}
          </div>
        ) : null}

        {plan?.ok && <div className="ks-editor__row ks-rename__actions">
          <strong data-testid="rename-summary">
            {plan.rewrites} {plan.rewrites === 1 ? 'link' : 'links'} in {plan.documents} {plan.documents === 1 ? 'document' : 'documents'} will change
          </strong>
          {previewButton}
        </div>}

        {failure && <ErrorState title={plan ? 'Could not send rename for review' : 'Could not preview links'} error={failure} {...(!plan && { onRetry: preview })} />}

        {plan?.ok ? (
          <div className="ks-rename__plan">
            <div className="ks-rename__references">
              {groups.map((rows) => {
                const first = rows[0]
                if (!first) return null
                const links = rows.reduce((total, row) =>
                  total + Math.max(1, rewriteLine(row.before, plan.from, plan.to, row.uri).count), 0)
                return (
                  <section key={first.uri} className="ks-rename__group">
                    <h3 className="ks-rename__doc">{first.title}</h3>
                    <small>{links} {links === 1 ? 'link' : 'links'}</small>
                    {rows.map((c, i) => {
                      const lines = sections.get(c.uri)
                      const heading = lines?.[c.line - 1] === c.before
                        ? lines.slice(0, c.line).findLast(line => /^#{1,6}\s/.test(line))?.replace(/^#+\s+/, '')
                        : undefined
                      const section = c.section || (/^\s*-?\s*to:/.test(c.before) ? 'Details' : heading)
                      return (
                      <div key={`${c.section ?? ''}:${c.line}:${i}`} className="ks-rename__change" data-testid="rename-change" data-uri={c.uri}>
                        <small className="ks-dim">{section ? `${section}, line ${c.line}` : `Line ${c.line}`}</small>
                        <del className="ks-rename__line">{excerpt(c.before)}</del>
                        <div className="ks-rename__line">{excerpt(c.after)}</div>
                      </div>
                      )
                    })}
                  </section>
                )
              })}
            </div>
            <p className="ks-muted ks-typed-link">Knowledge checked only the links it can read.</p>
            {plan.edges.length > 0 && <p className="ks-muted ks-typed-link">
              Typed link: {Array.from(new Set(plan.edges.map(edge => index.data?.byUri.get(edge.srcUri)?.document.title ?? documentName(edge.srcUri)))).join(', ')}
            </p>}
            <div data-testid="rename-source" data-source={plan.source}>
              {plan.source !== 'engine' && <p className="ks-dim">Planned in Studio from contract reads. This server has no rename preview.</p>}
            </div>
            {filed ? (
              <div className="ks-banner" role="status" data-testid="rename-result">
                Proposal filed ({filed.status}). Nothing has been renamed yet.
              </div>
            ) : null}
          </div>
        ) : null}
        {!failure && !taken && <Disclosure summary="For developers">
          <code className="ks-editor__wrap">{address(uri, target)}</code>
          {filed && <p>Proposal ID {filed.id}</p>}
          {plan?.ok && <>
            {plan.links.map((link, i) => <div key={i}>
              <code>{link.uri}</code>
              <pre>{link.before}</pre><pre>{link.after}</pre>
            </div>)}
            {plan.edges.map((edge, i) => <p key={i}>{edge.kind} <code>{edge.srcUri}</code></p>)}
          </>}
        </Disclosure>}
        {plan?.ok && <p>Filing a proposal leaves the original file and links in place.</p>}
        <DialogFooter>
          <button type="button" className="ks-btn" onClick={onClose}>{plan?.ok ? 'Cancel' : 'Close'}</button>
          {!plan?.ok && !failure && previewButton}
          {plan?.ok && <button type="button" className="ks-btn ks-btn--primary" data-testid="rename-confirm"
            onClick={() => plan?.ok && confirm(plan)} disabled={!plan?.ok || busy !== null || filed !== null}>
            {busy === 'confirm' ? 'Filing…' : 'Send rename for review'}
          </button>}
        </DialogFooter>
      </div>
    </dialog>
  )
}
