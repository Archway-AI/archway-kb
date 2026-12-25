'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, useKbActions } from '../kb/context.tsx'
import { loadEditorSource, type EditorSource } from '../kb/markdown.ts'
import { lintMarkdown, type LintDiagnostic } from '../kb/lint.ts'
import { uriFromSegments } from '../kb/paths.ts'
import { podKindsOf } from '../kb/pods.ts'
import { LifecycleChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { MarkdownEditor, type MarkdownEditorHandle } from '../components/MarkdownEditor.tsx'
import { RenameDialog } from '../components/RenameDialog.tsx'
import { DiagnosticList, EditorPanes, EditorToolbar, useEditorPane } from '../components/EditorPanes.tsx'
import { FrontmatterDrawer } from '../components/FrontmatterDrawer.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { useUrlState } from '../kb/url-state.ts'
import { wikilinkOptions } from '../kb/wikilink-complete.ts'
import './editor.css'

export function EditorScreen({ segments }: { segments: string[] }) {
  const uri = uriFromSegments(segments)
  const index = useDocIndex()

  if (index.status === 'loading') return <div className="ks-page"><Loading label="Loading document index…" /></div>
  if (index.status === 'error') return <div className="ks-page"><ErrorState error={index.error} onRetry={index.reload} /></div>

  const row = uri ? index.data.byUri.get(uri) : undefined
  if (!uri || !row) {
    return (
      <div className="ks-page">
        <div className="ks-state" data-testid="editor-missing">
          <strong>No document at {uri ?? segments.join('/')}</strong>
          <StudioLink className="ks-btn" href="/library">
            Back to the library
          </StudioLink>
        </div>
      </div>
    )
  }
  return <EditorLoader key={uri} id={row.document.id} uri={uri} segments={segments} title={row.document.title} lifecycle={row.document.lifecycle} />
}

type DocProps = { id: string; uri: string; segments: string[]; title: string; lifecycle: string }

function EditorLoader(props: DocProps) {
  const { client } = useKb()
  const source = useAsync(() => loadEditorSource(client, props.id), `edit:${props.id}`)
  if (source.status === 'loading') return <div className="ks-page"><Loading label="Loading document…" /></div>
  if (source.status === 'error') return <div className="ks-page"><ErrorState error={source.error} onRetry={source.reload} /></div>
  return <EditorBody {...props} source={source.data} />
}

type InspectorTab = 'checks' | 'propose' | 'rename'

function EditorBody({ id, uri, segments, title, lifecycle, source }: DocProps & { source: EditorSource }) {
  const initial = source.markdown
  const actions = useKbActions()
  const index = useDocIndex()
  const knownUris = useMemo(() => (index.status === 'ready' ? index.data.knownUris : new Set<string>()), [index])
  const rows = useMemo(() => (index.status === 'ready' ? index.data.rows : []), [index])
  const bases = useBases()
  const podKinds = useMemo(() => (bases.status === 'ready' ? podKindsOf(bases.data.bases) : undefined), [bases])
  const lint = useCallback((text: string) => lintMarkdown(text, { selfUri: uri, knownUris, podKinds }), [uri, knownUris, podKinds])
  const complete = useCallback((query: string) => wikilinkOptions(rows, query, { selfUri: uri, podKinds }), [rows, uri, podKinds])
  const [deep] = useUrlState({ focus: '', rule: '' })
  const [pane, setPane] = useEditorPane()

  const [text, setText] = useState(initial)
  const [diagnostics, setDiagnostics] = useState<LintDiagnostic[]>(() => lint(initial))
  const handle = useRef<MarkdownEditorHandle | null>(null)
  const [rationale, setRationale] = useState('')
  const [proposing, setProposing] = useState(false)
  const [proposal, setProposal] = useState<{ id: string; status: string } | null>(null)
  const [proposalError, setProposalError] = useState<string | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(deep.focus === 'frontmatter')
  const [tab, setTab] = useState<InspectorTab>('checks')

  useEffect(() => {
    const t = setTimeout(() => setDiagnostics(lint(text)), 150)
    return () => clearTimeout(t)
  }, [text, lint])

  // `?rule=` (from Health's Edit) lands the cursor on the first diagnostic of that rule, once.
  const ruleApplied = useRef(false)
  const onReady = (h: MarkdownEditorHandle) => {
    handle.current = h
    if (ruleApplied.current || !deep.rule) return
    ruleApplied.current = true
    const hit = lint(initial).find((d) => d.rule === deep.rule)
    if (hit) h.select(hit.from, hit.to)
  }

  const errors = diagnostics.filter((d) => d.severity === 'error').length
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length
  const frontmatter = diagnostics.filter((d) => d.rule.startsWith('frontmatter-')).length
  const canPropose = errors === 0 && rationale.trim() !== '' && !proposing

  const propose = async () => {
    setProposing(true)
    setProposalError(null)
    try {
      const out = await actions.createProposal({ target: id, proposed_markdown: text, rationale: rationale.trim() })
      setProposal({ id: out.proposal_id, status: out.status })
    } catch (e) {
      setProposalError(e instanceof Error ? e.message : String(e))
    } finally {
      setProposing(false)
    }
  }

  const tabs = [
    { id: 'checks' as const, label: 'Checks', count: diagnostics.length, testId: 'inspector-checks' },
    { id: 'propose' as const, label: 'Propose', testId: 'inspector-propose' },
    { id: 'rename' as const, label: 'Rename', testId: 'inspector-rename' },
  ]

  return (
    <div className="ks-page ks-editor">
      <header>
        <h1 className="ks-page__title">{title}</h1>
        <div className="ks-chips">
          <LifecycleChip lifecycle={lifecycle} />
          <span className="ks-editor__mono ks-editor__wrap" data-testid="editor-uri">{uri}</span>
        </div>
        <p className="ks-page__dek">
          Edits are never written directly. Propose an update and the engine applies it when it is accepted.{' '}
          <StudioLink href={`/doc/${segments.join('/')}`}>Back to reader</StudioLink>
        </p>
        {source.origin === 'composed' ? (
          <div className="ks-banner" role="status" data-testid="editor-source-composed">
            This server does not serve source files, so this text is rebuilt from the document&apos;s sections and graph edges. Empty headings are missing.
          </div>
        ) : null}
      </header>

      <div className="ks-editor__layout">
        <div className="ks-editor__main">
          <EditorToolbar pane={pane} onPane={setPane} onFrontmatter={() => setDrawerOpen(true)} />
          <EditorPanes
            pane={pane}
            text={text}
            knownUris={knownUris}
            editor={<MarkdownEditor initialText={initial} lint={lint} onChange={setText} onReady={onReady} complete={complete} />}
          />
        </div>

        <aside className="ks-editor__side">
          <section className="ks-card">
            <UnderlineTabs label="Inspector" tabs={tabs} value={tab} onChange={setTab} idPrefix="ks-inspector" />
            <div className="ks-editor__tabpanel" role="tabpanel" aria-labelledby={`ks-inspector-${tab}`}>
              {tab === 'checks' ? (
                <>
                  <p className="ks-editor__status" data-testid="frontmatter-status" data-valid={frontmatter === 0}>
                    {frontmatter === 0 ? 'Frontmatter valid (archway.kb.v1)' : `Frontmatter: ${frontmatter} problem${frontmatter === 1 ? '' : 's'}`}
                  </p>
                  <div className="ks-chips">
                    <span className="ks-chip" data-tone={errors ? 'danger' : 'success'}><span className="ks-chip__value">{errors} errors</span></span>
                    <span className="ks-chip" data-tone={warnings ? 'warning' : 'neutral'}><span className="ks-chip__value">{warnings} warnings</span></span>
                  </div>
                  <DiagnosticList diagnostics={diagnostics} onPick={(d) => {
                      if (pane === 'preview') setPane('split')
                      handle.current?.select(d.from, d.to)
                    }} />
                </>
              ) : tab === 'propose' ? (
                <>
                  <label className="ks-editor__label" htmlFor="ks-rationale">
                    Rationale (required)
                  </label>
                  <input id="ks-rationale" className="ks-input" data-testid="propose-rationale" value={rationale} onChange={(e) => setRationale(e.target.value)} placeholder="Why this change" />
                  <div className="ks-editor__row">
                    <button type="button" className="ks-btn ks-btn--primary" data-testid="propose-update" disabled={!canPropose} onClick={propose}>
                      {proposing ? 'Filing…' : 'Propose update'}
                    </button>
                  </div>
                  {errors > 0 ? <p className="ks-dim">Fix the {errors} error{errors === 1 ? '' : 's'} before proposing.</p> : null}
                  {proposalError ? <div className="ks-banner ks-editor__fail" role="alert">{proposalError}</div> : null}
                  {proposal ? (
                    <div className="ks-banner" role="status" data-testid="proposal-result">
                      Filed proposal <span className="ks-editor__mono">{proposal.id}</span> ({proposal.status}).
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <p className="ks-dim">Moving a page rewrites every link that points at it, as one proposal per affected document.</p>
                  <div className="ks-editor__row">
                    <button type="button" className="ks-btn" data-testid="rename-open" onClick={() => setRenameOpen(true)}>
                      Rename…
                    </button>
                  </div>
                </>
              )}
            </div>
          </section>
        </aside>
      </div>

      <RenameDialog open={renameOpen} onClose={() => setRenameOpen(false)} documentId={id} uri={uri} currentText={text} />
      {drawerOpen ? <FrontmatterDrawer text={text} onClose={() => setDrawerOpen(false)} onApply={(next) => handle.current?.replaceAll(next)} /> : null}
    </div>
  )
}
