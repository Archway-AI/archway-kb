'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { parsePodUri } from '@archwayai/kb-contract'
import { DiagnosticList, EditorPanes, EditorToolbar, useEditorPane } from '../components/EditorPanes.tsx'
import { FrontmatterDrawer } from '../components/FrontmatterDrawer.tsx'
import { MarkdownEditor, type MarkdownEditorHandle } from '../components/MarkdownEditor.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { StudioLink, useBases, useDocIndex, useKbActions, usePodScope, usePods, useStudioLocation, type DocIndex } from '../kb/context.tsx'
import { newDocPrefill } from '../kb/telemetry.ts'
import { lintMarkdown, type LintDiagnostic } from '../kb/lint.ts'
import { podOf } from '../kb/paths.ts'
import { podKindsOf, podLabel, type Base } from '../kb/pods.ts'
import { folderOf } from '../kb/bursts.ts'
import { renderTemplate } from '../kb/templates.ts'
import { wikilinkOptions } from '../kb/wikilink-complete.ts'
import './editor.css'

/** `Holiday Freeze Window!` → `holiday-freeze-window`. */
export function slugify(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
}

export interface NewDocInput {
  pod: string
  lane: 'law' | 'evidence'
  folder: string
  title: string
}

/** The pod:// URI a new document would get, or null while the title or folder cannot make one. */
export function newDocUri({ pod, lane, folder, title }: NewDocInput): string | null {
  const slug = slugify(title)
  if (!pod || !slug) return null
  const dir = folder
    .split('/')
    .map((s) => slugify(s))
    .filter(Boolean)
    .join('/')
  const uri = `pod://${pod}/${lane}/${dir ? `${dir}/` : ''}${slug}.md`
  return parsePodUri(uri).ok ? uri : null
}

/** archway.kb.v1 frontmatter for a draft, then starter headings for its type (see `templates.ts`). */
export function seedNewDocument(input: { title: string; type: string; lane: 'law' | 'evidence'; authority: string; validFrom: string; answers?: readonly string[] }): string {
  return renderTemplate(input)
}

/** The contract caps a rationale at 4000 characters; the proposed location is appended to it. */
export const RATIONALE_LIMIT = 4000
const locationNote = (uri: string) => `\n\nProposed location: ${uri}`

/** The longest rationale the author may type so the filed one, location included, still fits. */
export function rationaleMax(uri: string | null): number {
  return Math.max(100, RATIONALE_LIMIT - 32 - (uri ?? '').length)
}

const mostCommon = (xs: readonly string[]) => {
  const c = new Map<string, number>()
  for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1)
  return [...c].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0]
}

export function NewDocumentScreen() {
  const index = useDocIndex()
  const bases = useBases()
  const pods = usePods()
  // Wait for /pods too, so the first pod chosen is never a read-only one. If it fails, every pod counts as writable.
  if (index.status === 'loading' || bases.status === 'loading' || pods.status === 'loading') return <Loading label="Loading pods…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  if (bases.status === 'error') return <ErrorState error={bases.error} onRetry={bases.reload} />
  return <NewDocument index={index.data} bases={bases.data.bases} />
}

function NewDocument({ index, bases }: { index: DocIndex; bases: readonly Base[] }) {
  const pods = usePods()
  const actions = useKbActions()
  const { podScope } = usePodScope()
  const readOnly = useMemo(() => new Set(pods.status === 'ready' ? pods.data.pods.filter((p) => p.read_only).map((p) => p.slug) : []), [pods])
  const writable = bases.filter((b) => !readOnly.has(b.slug))
  const firstPod = (podScope && writable.some((b) => b.slug === podScope) ? podScope : writable[0]?.slug) ?? ''
  const [chosenPod, setPod] = useState(firstPod)
  // Clamped while rendering: a pod that is (or became) read-only is never the target.
  const pod = writable.some((b) => b.slug === chosenPod) ? chosenPod : firstPod
  const [lane, setLane] = useState<'law' | 'evidence'>('law')
  const inPod = useMemo(() => index.rows.filter((r) => podOf(r.uri) === pod && r.document.lane === lane), [index, pod, lane])
  const types = useMemo(() => [...new Set(inPod.map((r) => r.document.type))].sort(), [inPod])
  const folders = useMemo(() => [...new Set(inPod.map((r) => folderOf(r.uri)).filter((f) => f !== lane))].sort(), [inPod, lane])
  const [type, setType] = useState('')
  const [customType, setCustomType] = useState('')
  const [folder, setFolder] = useState('')
  const { search } = useStudioLocation()
  // `?title=` and `?answer=` arrive from Retrieval's "New document from this question".
  const [prefill] = useState(() => newDocPrefill(search))
  const [title, setTitle] = useState(prefill.title)
  const [rationale, setRationale] = useState('')
  const effectiveType = (type === '__custom' ? customType.trim() : type) || types[0] || 'note'
  const authority = mostCommon(inPod.map((r) => r.document.authority)) ?? 'editors'
  const uri = newDocUri({ pod, lane, folder, title })
  const taken = uri ? index.knownUris.has(uri) : false
  const [validFrom] = useState(() => new Date().toISOString().slice(0, 10) + 'T00:00:00Z')

  const seed = seedNewDocument({ title: title.trim(), type: effectiveType, lane, authority, validFrom, answers: prefill.answers })
  const [text, setText] = useState(seed)
  const [edited, setEdited] = useState(false)
  const [editorKey, setEditorKey] = useState(0)
  const handle = useRef<MarkdownEditorHandle | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: true; id: string } | { ok: false; message: string } | null>(null)

  // Until the author types in the editor, the seed follows the form fields.
  const [lastSeed, setLastSeed] = useState(seed)
  if (!edited && seed !== lastSeed) {
    setLastSeed(seed)
    setText(seed)
    setEditorKey((k) => k + 1)
  }

  const podKinds = useMemo(() => podKindsOf(bases), [bases])
  const selfUri = uri ?? `pod://${pod || 'primary'}/${lane}/untitled.md`
  const lint = useCallback((t: string) => lintMarkdown(t, { selfUri, knownUris: index.knownUris, podKinds }), [selfUri, index, podKinds])
  const [diagnostics, setDiagnostics] = useState<LintDiagnostic[]>(() => lint(seed))
  useEffect(() => {
    const t = setTimeout(() => setDiagnostics(lint(text)), 150)
    return () => clearTimeout(t)
  }, [text, lint])
  const complete = useCallback((q: string) => wikilinkOptions(index.rows, q, { selfUri, podKinds }), [index, selfUri, podKinds])
  const [pane, setPane] = useEditorPane()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [tab, setTab] = useState<'checks' | 'propose'>('checks')
  const errors = diagnostics.filter((d) => d.severity === 'error')
  const maxRationale = rationaleMax(uri)
  const filed = result?.ok === true
  const canSubmit = !busy && !filed && !!uri && !taken && title.trim() !== '' && rationale.trim() !== '' && rationale.trim().length <= maxRationale && errors.length === 0

  const submit = async () => {
    if (!uri) return
    setBusy(true)
    setResult(null)
    try {
      const out = await actions.createProposal({ title: title.trim(), proposed_markdown: text, rationale: `${rationale.trim()}${locationNote(uri)}` })
      setResult({ ok: true, id: out.proposal_id })
    } catch (e) {
      setResult({ ok: false, message: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ks-page ks-editor ks-newdoc">
      <h1 className="ks-page__title">New document</h1>
      <p className="ks-page__dek">A new page starts as a proposal. Nothing is written until someone accepts it in Proposals.</p>

      <div className="ks-editor__layout">
        <div className="ks-editor__main">
          <div className="ks-card ks-newdoc__form">
            <div className="ks-newdoc__grid">
              <label className="ks-field">
                <span>Pod</span>
                <select className="ks-select" value={pod} onChange={(e) => setPod(e.target.value)} data-testid="new-pod">
                  {writable.map((b) => (
                    <option key={b.slug} value={b.slug}>
                      {podLabel(b)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="ks-field">
                <span>Lane</span>
                <select className="ks-select" value={lane} onChange={(e) => setLane(e.target.value as 'law' | 'evidence')} data-testid="new-lane">
                  <option value="law">law</option>
                  <option value="evidence">evidence</option>
                </select>
              </label>
              <label className="ks-field">
                <span>Type</span>
                <select className="ks-select" value={type} onChange={(e) => setType(e.target.value)} data-testid="new-type">
                  <option value="">{types[0] ?? 'note'}</option>
                  {types.slice(1).map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                  <option value="__custom">Custom…</option>
                </select>
              </label>
              {type === '__custom' ? (
                <label className="ks-field">
                  <span>Custom type</span>
                  <input className="ks-input" value={customType} onChange={(e) => setCustomType(e.target.value)} placeholder="playbook" />
                </label>
              ) : null}
              <label className="ks-field">
                <span>Folder</span>
                <input className="ks-input" list="ks-new-folders" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder={folders[0] ?? 'notes'} data-testid="new-folder" />
                <datalist id="ks-new-folders">
                  {folders.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </label>
              <label className="ks-field ks-newdoc__title">
                <span>Title</span>
                <input className="ks-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Holiday freeze window" data-testid="new-title" />
              </label>
            </div>
            <p className="ks-newdoc__uri" data-testid="new-uri" data-taken={taken ? 'true' : undefined}>
              <span className="ks-dim">Will live at</span> <span className="ks-mono">{uri ?? '—'}</span>
              {taken ? (
                <span className="ks-notice" data-tone="danger" role="alert">
                  A document already lives at this URI. Pick another title or folder.
                </span>
              ) : null}
            </p>
          </div>
          <EditorToolbar pane={pane} onPane={setPane} onFrontmatter={() => setDrawerOpen(true)} />
          <EditorPanes
            pane={pane}
            text={text}
            knownUris={index.knownUris}
            editor={
              <MarkdownEditor
                key={editorKey}
                initialText={text}
                lint={lint}
                complete={complete}
                onChange={(t) => {
                  setEdited(true)
                  setText(t)
                }}
                onReady={(h) => (handle.current = h)}
              />
            }
          />
        </div>

        <aside className="ks-editor__side">
          <section className="ks-card">
            <UnderlineTabs
              label="Inspector"
              idPrefix="ks-new-inspector"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'checks', label: 'Checks', count: diagnostics.length, testId: 'inspector-checks' },
                { id: 'propose', label: 'Propose', testId: 'inspector-propose' },
              ]}
            />
            <div className="ks-editor__tabpanel" role="tabpanel" aria-labelledby={`ks-new-inspector-${tab}`}>
              {tab === 'checks' ? (
                <DiagnosticList
                  diagnostics={diagnostics}
                  onPick={(d) => {
                    if (pane === 'preview') setPane('split')
                    handle.current?.select(d.from, d.to)
                  }}
                />
              ) : (
                <>
                  <label className="ks-editor__label" htmlFor="ks-new-rationale">
                    Rationale (required)
                  </label>
                  <input id="ks-new-rationale" className="ks-input" value={rationale} maxLength={maxRationale} onChange={(e) => setRationale(e.target.value)} placeholder="Why this page is needed" data-testid="new-rationale" />
                  <div className="ks-editor__row">
                    <button type="button" className="ks-btn ks-btn--primary" disabled={!canSubmit} onClick={submit} data-testid="new-submit">
                      {busy ? 'Filing…' : filed ? 'Proposed' : 'Propose document'}
                    </button>
                  </div>
                  {errors.length > 0 ? <p className="ks-dim">Fix the {errors.length} error{errors.length === 1 ? '' : 's'} before proposing.</p> : null}
                  {result?.ok ? (
                    <div className="ks-banner ks-banner--ok" role="status" data-testid="new-result">
                      Filed proposal <span className="ks-mono">{result.id}</span>. <StudioLink href="/proposals">Review it in Proposals →</StudioLink>
                    </div>
                  ) : null}
                  {result && !result.ok ? (
                    <div className="ks-notice" data-tone="danger" role="alert">
                      {result.message}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </section>
        </aside>
      </div>
      {drawerOpen ? <FrontmatterDrawer text={text} onClose={() => setDrawerOpen(false)} onApply={(next) => handle.current?.replaceAll(next)} /> : null}
    </div>
  )
}
