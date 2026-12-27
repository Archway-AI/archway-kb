'use client'

import { Card, CardHeader, CardTitle, CardContent, Disclosure } from '@archwayai/ui/ui'
import { useEffect, useCallback, useMemo, useRef, useState } from 'react'
import { parsePodUri } from '@archwayai/kb-contract'
import { useChecks, DiagnosticList, EditorPanes, EditorToolbar, useEditorPane } from '../components/EditorPanes.tsx'
import { FrontmatterDrawer } from '../components/FrontmatterDrawer.tsx'
import { MarkdownEditor, type MarkdownEditorHandle } from '../components/MarkdownEditor.tsx'
import { DraftGuard } from '../components/DraftGuard.tsx'
import { PageActions } from '@archwayai/ui/frame'
import { Button, Input, SelectField } from '@archwayai/ui/ui'
import { ErrorState, Loading } from '../components/States.tsx'
import { StudioLink, useKb, useBases, useDocIndex, useKbActions, usePodScope, usePods, useStudioLocation, type DocIndex } from '../kb/context.tsx'
import { newDocPrefill } from '../kb/telemetry.ts'
import { lintMarkdown } from '../kb/lint.ts'
import { documentName, podOf, uriSegments } from '../kb/paths.ts'
import { podKindsOf, podLabel, type Base } from '../kb/pods.ts'
import { folderOf } from '../kb/bursts.ts'
import { splitFrontmatter } from '../kb/markdown.ts'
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

export function proposedAddress(uri: string, collection: string, title: string) {
  const [, lane, ...path] = uriSegments(uri)
  return [collection, lane === 'law' ? 'Rules' : 'Evidence', ...path.slice(0, -1).map(documentName), title.trim()].join(' / ')
}

const typeLabel = (type: string) => type.replace(/^./, letter => letter.toUpperCase())

/** archway.kb.v1 frontmatter for a draft, then starter headings for its type (see `templates.ts`). */
export function seedNewDocument(input: {
  title: string
  type: string
  lane: 'law' | 'evidence'
  authority: string
  validFrom: string
  answers?: readonly string[]
}): string {
  const template = renderTemplate(input)
  if (!input.answers?.length) return template
  const front = template.slice(0, splitFrontmatter(template).bodyOffset)
  const questions = input.answers.map(answer => answer.replace(/\s+/g, ' ').trim()).join('\n')
  return `${front}# ${input.title || 'Untitled'}\n\n## Summary\n\n## Questions\n${questions}\n\n## Answer\n`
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
  if (index.status === 'loading') return <Loading onRetry={index.reload} label="Loading collections…" />
  if (bases.status === 'loading') return <Loading onRetry={bases.reload} label="Loading collections…" />
  if (pods.status === 'loading') return <Loading onRetry={pods.reload} label="Loading collections…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  if (bases.status === 'error') return <ErrorState error={bases.error} onRetry={bases.reload} />
  if (pods.status === 'error') return <ErrorState error={pods.error} onRetry={pods.reload} />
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
  // Past questions travel in memory only.
  const { writingQuestion, setWritingQuestion, showToast } = useKb()
  const [prefill] = useState(() => newDocPrefill(search, search.has('question') ? writingQuestion : undefined))
  useEffect(() => { setWritingQuestion('') }, [setWritingQuestion])
  const answering = prefill.answers.length > 0
  const [title, setTitle] = useState(prefill.title)
  const [rationale, setRationale] = useState('')
  const effectiveType = (type === '__custom' ? customType.trim() : type) || types[0] || 'note'
  const authority = mostCommon(inPod.map((r) => r.document.authority)) ?? 'editors'
  const collection = writable.filter(b => b.slug === pod).map(podLabel)[0] ?? pod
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
  const [hiddenLines, setHiddenLines] = useState(0)
  const { diagnostics, checking } = useChecks(text, lint)

  const complete = useCallback((q: string) => wikilinkOptions(index.rows, q, { selfUri, podKinds }), [index, selfUri, podKinds])
  const [pane, setPane] = useEditorPane()
  const [drawerOpen, setDrawerOpen] = useState(false)

  const errors = diagnostics.filter((d) => d.severity === 'error')
  const maxRationale = rationaleMax(uri)
  const snapshot = JSON.stringify([chosenPod, lane, type, customType, folder, title, rationale, text])
  const [baseline, setBaseline] = useState(snapshot)
  const filed = result?.ok === true && snapshot === baseline
  const canSubmit =
    !checking &&
    !busy &&
    !filed &&
    !!uri &&
    !taken &&
    title.trim() !== '' &&
    rationale.trim() !== '' &&
    rationale.trim().length <= maxRationale &&
    errors.length === 0

  const submit = async () => {
    if (!uri) return
    setBusy(true)
    setResult(null)
    try {
      const out = await actions.createProposal({ title: title.trim(), proposed_markdown: text, rationale: `${rationale.trim()}${locationNote(uri)}` })
      showToast(`${title.trim()} sent for review`)
      setBaseline(snapshot)
      setResult({ ok: true, id: out.proposal_id })
    } catch (e) {
      setResult({ ok: false, message: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ks-page ks-editor ks-newdoc" data-answering={answering}>
      <h1 className="ks-page__title">New document</h1>
      <PageActions title="New document" back={{ label: 'Library', href: '/library' }}>
        <StudioLink href="/library" className="ks-btn">
          Discard
        </StudioLink>
      </PageActions>
      <DraftGuard description={`You have not sent ${title.trim() || 'this document'} for review. Your unsent changes will be lost.`} dirty={snapshot !== baseline} />
      <div className="ks-editor__layout" data-details={drawerOpen}>
        <div className="ks-editor__main">
          <div className="ks-card ks-newdoc__form">
            <div className="ks-newdoc__grid">
              <label className="ks-field ks-newdoc__title">
                <span>Title</span>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Holiday freeze window" data-testid="new-title" />
              </label>
              <label className="ks-field">
                <span>Collection</span>
                <SelectField aria-label="Collection" disabled={!writable.length} placeholder="None writable" value={pod} onValueChange={setPod} options={writable.map((b) => ({ value: b.slug, label: podLabel(b) }))} />
              </label>
              <label className="ks-field">
                <span>Kind</span>
                <SelectField
                  aria-label="Kind"
                  value={lane}
                  onValueChange={(v) => setLane(v === 'law' ? 'law' : 'evidence')}
                  options={[
                    { value: 'law', label: 'Rule' },
                    { value: 'evidence', label: 'Evidence' },
                  ]}
                />
              </label>
              <label className="ks-field">
                <span>Type</span>
                <SelectField
                  aria-label="Type"
                  value={type || '*'}
                  onValueChange={(v) => setType(v === '*' ? '' : v)}
                  options={[
                    { value: '*', label: typeLabel(types[0] ?? 'note') },
                    ...types.slice(1).map((t) => ({ value: t, label: typeLabel(t) })),
                    { value: '__custom', label: 'Custom…' },
                  ]}
                />
              </label>
              {type === '__custom' ? (
                <label className="ks-field ks-newdoc__title">
                  <span>Custom type</span>
                  <Input value={customType} onChange={(e) => setCustomType(e.target.value)} placeholder="playbook" />
                </label>
              ) : null}
              <label className="ks-field">
                <span>Folder</span>
                <Input
                  aria-invalid={!!taken}
                  type="text"
                  list="ks-new-folders"
                  value={folder}
                  onChange={(e) => setFolder(e.target.value)}
                  placeholder={folders[0] ?? 'notes'}
                  data-testid="new-folder"
                />
                {taken && <span role="alert" className="ks-field-error">This title and folder already belong to a document.</span>}
                <datalist id="ks-new-folders">
                  {folders.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </label>
            </div>
            <div className="ks-newdoc__uri" data-testid="new-uri" data-taken={taken ? 'true' : undefined}>
              {uri && collection ? <span className="ks-dim ks-address">Proposed address: {proposedAddress(uri, collection, title)}</span>
                : <span className="ks-dim">{!slugify(title) ? 'Enter a title to see the address' : !pod ? 'Choose a collection to see the address' : 'Choose a folder to see the address'}</span>}
              {(uri || answering) && <Disclosure summary="For developers">
                {uri}
                {result?.ok && <p>Proposal ID · {result.id}</p>}
                {answering && <button type="button" className="ks-btn" onClick={() => {
                  if (pane === 'preview') setPane('write')
                  handle.current?.select(1, 1)
                }}>Show file details</button>}
              </Disclosure>}
            </div>
          </div>
          <EditorToolbar pane={pane} onPane={setPane} onFrontmatter={() => setDrawerOpen(true)} />
          <EditorPanes
            pane={pane}
            text={text}
            knownUris={index.knownUris}
            editor={
              <MarkdownEditor
                onFoldChange={setHiddenLines}
                key={editorKey}
                initialText={text}
                bodyFirst={answering}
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
          {!writable.length && <p className="ks-notice" data-tone="warning" role="alert">No writable collection is available.</p>}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center justify-between">
                Checks
                {!checking && !diagnostics.length && <span className="ks-newdoc__ok" role="status">No problems</span>}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <p>Links, details and private information are checked as you write.</p>
              {(checking || diagnostics.length > 0) && <DiagnosticList hiddenLines={hiddenLines}
                text={text}
                checking={checking}
                diagnostics={diagnostics}
                onPick={(d) => {
                  if (pane === 'preview') setPane('write')
                  handle.current?.select(d.from, d.to)
                }}
              />}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Send for review</CardTitle></CardHeader>
            <CardContent>
              <label className="ks-editor__label" htmlFor="ks-new-rationale">
                Why this page is needed (required)
              </label>
              <Input
                id="ks-new-rationale"
                value={rationale}
                maxLength={maxRationale}
                onChange={(e) => setRationale(e.target.value)}
                placeholder="Why this page is needed"
                data-testid="new-rationale"
              />
              <p>Send for review files a proposal. A person applies the approved document.</p>
              {result && !result.ok ? (
                <div className="ks-notice" data-tone="danger" role="alert">
                  {/^(this )?collection is read.only[.]?$/i.test(result.message) ? 'Collection is read only' :
                    (/read.only/i.test(result.message) ? 'Collection is read only · ' : 'Could not send for review · ') + result.message}
                </div>
              ) : null}
              {result?.ok && (
                <p className="ks-newdoc__ok" role="status" data-testid="new-result">
                  Sent for review · <StudioLink href={`/proposals?id=${encodeURIComponent(result.id)}`}>Open</StudioLink>
                </p>
              )}
              <div className="ks-editor__row">
                {filed && result?.ok ? <StudioLink className="ks-btn ks-btn--primary" href={`/proposals?id=${encodeURIComponent(result.id)}`}>Review proposal</StudioLink> : <Button variant={canSubmit ? 'ink' : 'secondary'} disabled={!canSubmit} onClick={submit} data-testid="new-submit">
                  {busy ? 'Filing…' : 'Send for review'}
                </Button>}
              </div>
              {!checking && errors.length > 0 ? (
                <p className="ks-dim">
                  Fix {errors.length} problem{errors.length === 1 ? '' : 's'} before you send this.
                </p>
              ) : null}
            </CardContent>
          </Card>
        </aside>
      </div>
      {drawerOpen ? <FrontmatterDrawer collection={collection} text={text} onClose={() => setDrawerOpen(false)} onApply={(next) => handle.current?.replaceAll(next)} /> : null}
    </div>
  )
}
