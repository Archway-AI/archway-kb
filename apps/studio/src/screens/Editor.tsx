'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAsync, useDocIndex, useKb } from '../kb/context.tsx'
import { loadEditorSource, type EditorSource } from '../kb/markdown.ts'
import { lintMarkdown, type LintDiagnostic } from '../kb/lint.ts'
import { uriFromSegments } from '../kb/paths.ts'
import { podKindsOf } from '../kb/pods.ts'
import { LifecycleChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { MarkdownEditor, type MarkdownEditorHandle } from '../components/MarkdownEditor.tsx'
import { RenameDialog } from '../components/RenameDialog.tsx'
import './editor.css'

export function EditorScreen({ segments }: { segments: string[] }) {
  const { href } = useKb()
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
          <Link className="ks-btn" href={href('/')}>
            Back to the library
          </Link>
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

function EditorBody({ id, uri, segments, title, lifecycle, source }: DocProps & { source: EditorSource }) {
  const initial = source.markdown
  const { client, href } = useKb()
  const index = useDocIndex()
  const knownUris = useMemo(() => (index.status === 'ready' ? index.data.knownUris : new Set<string>()), [index])
  const bases = useAsync(() => client.listBases(), 'bases')
  const podKinds = useMemo(() => (bases.status === 'ready' ? podKindsOf(bases.data.bases) : undefined), [bases])
  const lint = useCallback((text: string) => lintMarkdown(text, { selfUri: uri, knownUris, podKinds }), [uri, knownUris, podKinds])

  const [text, setText] = useState(initial)
  const [diagnostics, setDiagnostics] = useState<LintDiagnostic[]>(() => lint(initial))
  const handle = useRef<MarkdownEditorHandle | null>(null)
  const [rationale, setRationale] = useState('')
  const [proposing, setProposing] = useState(false)
  const [proposal, setProposal] = useState<{ id: string; status: string } | null>(null)
  const [proposalError, setProposalError] = useState<string | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)

  useEffect(() => {
    const t = setTimeout(() => setDiagnostics(lint(text)), 150)
    return () => clearTimeout(t)
  }, [text, lint])

  const errors = diagnostics.filter((d) => d.severity === 'error').length
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length
  const frontmatter = diagnostics.filter((d) => d.rule.startsWith('frontmatter-')).length
  const canPropose = errors === 0 && rationale.trim() !== '' && !proposing

  const propose = async () => {
    setProposing(true)
    setProposalError(null)
    try {
      const out = await client.createProposal({ target: id, proposed_markdown: text, rationale: rationale.trim() })
      setProposal({ id: out.proposal_id, status: out.status })
    } catch (e) {
      setProposalError(e instanceof Error ? e.message : String(e))
    } finally {
      setProposing(false)
    }
  }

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
          <Link href={href(`/doc/${segments.join('/')}`)}>Back to reader</Link>
        </p>
        {source.origin === 'composed' ? (
          <div className="ks-banner" role="status" data-testid="editor-source-composed">
            This server does not serve source files, so this text is rebuilt from the document&apos;s sections and graph edges. Empty headings are missing.
          </div>
        ) : null}
      </header>

      <div className="ks-editor__layout">
        <div className="ks-editor__main">
          <MarkdownEditor initialText={initial} lint={lint} onChange={setText} onReady={(h) => (handle.current = h)} />
        </div>

        <aside className="ks-editor__side">
          <section className="ks-card">
            <h2 className="ks-card__title">Diagnostics</h2>
            <p className="ks-editor__status" data-testid="frontmatter-status" data-valid={frontmatter === 0}>
              {frontmatter === 0 ? 'Frontmatter valid (archway.kb.v1)' : `Frontmatter: ${frontmatter} problem${frontmatter === 1 ? '' : 's'}`}
            </p>
            <div className="ks-chips">
              <span className="ks-chip" data-tone={errors ? 'danger' : 'success'}><span className="ks-chip__value">{errors} errors</span></span>
              <span className="ks-chip" data-tone={warnings ? 'warning' : 'neutral'}><span className="ks-chip__value">{warnings} warnings</span></span>
            </div>
            {diagnostics.length === 0 ? (
              <p className="ks-dim">No problems found.</p>
            ) : (
              <ul className="ks-editor__diags">
                {diagnostics.map((d, i) => (
                  <li key={`${d.rule}:${d.from}:${i}`}>
                    <button type="button" className="ks-editor__diag" data-testid="lint-diagnostic" data-severity={d.severity} data-rule={d.rule} onClick={() => handle.current?.select(d.from, d.to)}>
                      <span className="ks-editor__sev">{d.severity}</span>
                      <span className="ks-editor__rule">{d.rule}</span>
                      <span className="ks-editor__msg">{d.message}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="ks-card">
            <h2 className="ks-card__title">Propose update</h2>
            <label className="ks-editor__label" htmlFor="ks-rationale">
              Rationale (required)
            </label>
            <input id="ks-rationale" className="ks-input" data-testid="propose-rationale" value={rationale} onChange={(e) => setRationale(e.target.value)} placeholder="Why this change" />
            <div className="ks-editor__row">
              <button type="button" className="ks-btn ks-btn--primary" data-testid="propose-update" disabled={!canPropose} onClick={propose}>
                {proposing ? 'Filing…' : 'Propose update'}
              </button>
              <button type="button" className="ks-btn" data-testid="rename-open" onClick={() => setRenameOpen(true)}>
                Rename…
              </button>
            </div>
            {errors > 0 ? <p className="ks-dim">Fix the {errors} error{errors === 1 ? '' : 's'} before proposing.</p> : null}
            {proposalError ? <div className="ks-banner ks-editor__fail" role="alert">{proposalError}</div> : null}
            {proposal ? (
              <div className="ks-banner" role="status" data-testid="proposal-result">
                Filed proposal <span className="ks-editor__mono">{proposal.id}</span> ({proposal.status}).
              </div>
            ) : null}
          </section>
        </aside>
      </div>

      <RenameDialog open={renameOpen} onClose={() => setRenameOpen(false)} documentId={id} uri={uri} currentText={text} />
    </div>
  )
}
