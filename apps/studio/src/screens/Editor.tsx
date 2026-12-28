'use client'

import { X } from 'lucide-react'
import { Disclosure } from '@archwayai/ui/ui'
import { useCallback, useMemo, useRef, useState } from 'react'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, useKbActions } from '../kb/context.tsx'
import { loadEditorSource, type EditorSource } from '../kb/markdown.ts'
import { saveLocalDraft } from '../kb/save-draft.ts'
import { lintMarkdown } from '../kb/lint.ts'
import { podOf, uriFromSegments } from '../kb/paths.ts'
import { podLabels, podKindsOf } from '../kb/pods.ts'
import { LifecycleChip } from '../components/Chips.tsx'
import { ErrorState, IndexLoading, Loading } from '../components/States.tsx'
import { MarkdownEditor, type MarkdownEditorHandle } from '../components/MarkdownEditor.tsx'
import { RenameDialog } from '../components/RenameDialog.tsx'
import { useChecks, DiagnosticList, EditorPanes, EditorToolbar, useEditorPane } from '../components/EditorPanes.tsx'
import { FrontmatterDrawer } from '../components/FrontmatterDrawer.tsx'
import { ChangedLines } from '../components/ChangedLines.tsx'
import { computeDiff, unifiedHunks } from '../kb/diff.ts'
import { useMediaQuery } from '../kb/media.ts'
import { DraftGuard } from '../components/DraftGuard.tsx'
import { PageActions } from '@archwayai/ui/frame'
import { Button, Input } from '@archwayai/ui/ui'
import { useUrlState } from '../kb/url-state.ts'
import { wikilinkOptions } from '../kb/wikilink-complete.ts'
import './editor.css'

export function SendForReview({
  onSend,
  checking,
  errors,
  changed,
  rationale,
  proposing,
}: {
  onSend: () => void
  checking: boolean
  errors: number
  changed: boolean
  rationale: string
  proposing: boolean
}) {
  const enabled = !checking && errors === 0 && changed && rationale.trim() !== '' && !proposing
  return (
    <Button variant="ink" data-testid="propose-update" disabled={!enabled} onClick={onSend}>
      {proposing ? 'Filing…' : 'Send for review'}
    </Button>
  )
}

export function EditorScreen({ segments }: { segments: string[] }) {
  const uri = uriFromSegments(segments)
  const index = useDocIndex()

  if (index.status === 'loading')
    return (
      <div className="ks-page">
        <IndexLoading onRetry={index.reload} label="Loading document index…" />
      </div>
    )
  if (index.status === 'error')
    return (
      <div className="ks-page">
        <ErrorState error={index.error} onRetry={index.reload} />
      </div>
    )

  const row = uri ? index.data.byUri.get(uri) : undefined
  if (!uri || !row) {
    return (
      <div className="ks-page">
        <PageActions title="Document" back={{ label: 'Library', href: '/library' }} />
        <div className="ks-state ks-empty-result" data-testid="editor-missing">
          <strong>No document at this address</strong>
          <Disclosure summary="Document address">{uri ?? segments.join('/')}</Disclosure>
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
  const [closed, setClosed] = useState(false)
  const source = useAsync(() => loadEditorSource(client, props.id), `edit:${props.id}`)
  if (source.status === 'loading')
    return (
      <div className="ks-page">
        <Loading onRetry={source.reload} label="Loading document…" />
      </div>
    )
  if (source.status === 'error')
    return (
      <div className="ks-page">
        <PageActions title={props.title} back={{ label: 'Library', href: '/library' }}>
          <Button disabled>Preview</Button>
          <Button disabled>Details</Button>
          {closed && <Button onClick={() => setClosed(false)}>Show review</Button>}
        </PageActions>
        <div className="ks-editor__layout ks-edit-layout" data-details={closed}>
          <ErrorState title="Could not read the source" error={source.error} onRetry={source.reload} />
          {!closed && <aside className="ks-review">
            <ReviewHeading checks={false} close={() => setClosed(true)} />
            <div className="ks-review__body">Load the source before sending a change.</div>
            <footer>
              <Button variant="secondary" disabled>Send for review</Button>
              <StudioLink className="ks-btn" href={`/doc/${props.segments.join('/')}`}>Discard</StudioLink>
            </footer>
          </aside>}
        </div>
      </div>
    )
  return <EditorBody {...props} source={source.data} />
}

function ReviewHeading({ checks, close }: { checks: boolean; close: () => void }) {
  return <header>
    <div>
      <h2>{checks ? 'Checks' : 'Send for review'}</h2>
      {!checks && <p className="ks-muted">Active documents change after a person agrees.</p>}
    </div>
    <button type="button" aria-label="Close review" onClick={close}><X size={16} /></button>
  </header>
}

function EditorBody({ id, uri, segments, title, lifecycle, source }: DocProps & { source: EditorSource }) {
  const initial = source.markdown
  const actions = useKbActions()
  const { showToast } = useKb()
  const index = useDocIndex()
  const knownUris = useMemo(() => (index.status === 'ready' ? index.data.knownUris : new Set<string>()), [index])
  const rows = useMemo(() => (index.status === 'ready' ? index.data.rows : []), [index])
  const bases = useBases()
  const labels = useMemo(() => podLabels(bases.data?.bases ?? []), [bases])
  const collection = labels.get(podOf(uri)) ?? podOf(uri)
  const [closed, setClosed] = useState(false)
  const podKinds = useMemo(() => (bases.status === 'ready' ? podKindsOf(bases.data.bases) : undefined), [bases])
  const lint = useCallback((text: string) => lintMarkdown(text, { selfUri: uri, knownUris, podKinds }), [uri, knownUris, podKinds])
  const complete = useCallback((query: string) => wikilinkOptions(rows, query, { selfUri: uri, podKinds })
    .map(option => ({ ...option, collection: labels.get(podOf(option.uri)) })), [rows, uri, podKinds, labels])
  const [deep] = useUrlState({ focus: '', rule: '' })
  const [pane, setPane] = useEditorPane()

  const [text, setText] = useState(initial)
  const [hiddenLines, setHiddenLines] = useState(0)
  const { diagnostics, checking } = useChecks(text, lint)
  const handle = useRef<MarkdownEditorHandle | null>(null)
  const [rationale, setRationale] = useState('')
  const [proposing, setProposing] = useState(false)
  const [proposal, setProposal] = useState<{ id: string; status: string } | null>(null)
  const [proposalError, setProposalError] = useState<string | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const detailsTrigger = useRef<HTMLButtonElement | null>(null)
  const closeDetails = () => {
    setDrawerOpen(false)
    requestAnimationFrame(() => detailsTrigger.current?.focus({ preventScroll: true }))
  }
  const [drawerOpen, setDrawerOpen] = useState(deep.focus === 'frontmatter')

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

  const frontmatter = diagnostics.filter((d) => d.rule.startsWith('frontmatter-')).length
  const [submitted, setSubmitted] = useState({ text: initial, rationale: '' })
  const dirty = text !== submitted.text || rationale !== submitted.rationale

  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<{ text: string; at: string } | null>(null)
  const save = async () => {
    setSaving(true)
    try {
      const result = await saveLocalDraft(text)
      if (result === 'saved') setSaved({ text, at: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) })
      if (result === 'requested') showToast('Markdown download requested')
    } catch {
      showToast('Could not save the draft. Your changes are still here.')
    } finally {
      setSaving(false)
    }
  }

  const changes = useMemo(() => checking || initial === text ? null : computeDiff(initial, text), [checking, initial, text])

  const propose = async () => {
    setProposing(true)
    setProposalError(null)
    try {
      const out = await actions.createProposal({ target: id, proposed_markdown: text, rationale: rationale.trim() })
      showToast(`${title} is sent for review`)
      setSubmitted({ text, rationale })
      setProposal({ id: out.proposal_id, status: out.status })
    } catch (e) {
      setProposalError(e instanceof Error ? e.message : String(e))
    } finally {
      setProposing(false)
    }
  }

  const checks = errors > 0
  const problems = (
    <DiagnosticList hiddenLines={hiddenLines}
      text={text}
      checking={checking}
      checks={checks}
      diagnostics={diagnostics}
      onPick={(d) => {
        if (pane === 'preview') setPane('write')
        handle.current?.select(d.from, d.to)
      }}
    />
  )
  const phone = useMediaQuery('(max-width: 767px)')
  const excerptOnly = phone && pane === 'split' && !checks && !changes?.summary && !changes?.simplified
  const discardInMenu = phone && (excerptOnly || closed || drawerOpen)
  const discard = (
    <>
      <DraftGuard title={title}
        dirty={dirty}
        discard={() => {
          handle.current?.replaceAll(submitted.text)
          setRationale(submitted.rationale)
        }}
      />
      {!dirty && <StudioLink className="ks-btn" href={`/doc/${segments.join('/')}`}>Discard</StudioLink>}
    </>
  )
  const comparison = (
    changes && (
      <section aria-label="What changes">
        <h3>What changes</h3>
        {changes.summary ? <p>Too large for a line comparison. Review the full draft before sending.</p> : (
          <>
            {changes.simplified && <p>Approximate comparison</p>}
            <ChangedLines plain hunks={unifiedHunks(changes.lines)} />
          </>
        )}
      </section>
    )
  )
  return (
    <div className="ks-page ks-editor">
      <header>
        <h1 className="ks-page__title">{title} <LifecycleChip lifecycle={lifecycle} /></h1>
        <PageActions title={title} back={{ label: 'Library', href: '/library' }}>
          <Button className="ks-edit-preview" onClick={() => setPane(pane === 'preview' ? 'write' : 'preview')}>{pane === 'preview' ? 'Write' : 'Preview'}</Button>
          <Button data-testid="frontmatter-open" onClick={e => { detailsTrigger.current = e.currentTarget; setDrawerOpen(true) }}>Details</Button>
          {checks && <Button data-testid="rename-open" onClick={() => setRenameOpen(true)}>Rename</Button>}
          {closed && <Button onClick={() => setClosed(false)}>Show review</Button>}
        </PageActions>
        {source.origin === 'composed' ? (
          <div className="ks-banner" role="status" data-testid="editor-source-composed">
            This server does not serve source files, so this text is rebuilt from the document&apos;s sections and graph edges. Empty headings are missing.
          </div>
        ) : null}
      </header>

      <div className="ks-editor__layout ks-edit-layout" data-details={drawerOpen || closed}>
        <div className="ks-editor__main">
          <div className="ks-edit-tools">
            {dirty && saved?.text === text
              ? <p role="status"><strong>Edit</strong> · Saved on this computer at {saved.at}</p>
              : <EditorToolbar pane={pane} onPane={setPane} />}
            {dirty && saved?.text !== text && <span className="ks-muted" role="status">Unsent changes</span>}
            <Disclosure summary="More">
              <div className="ks-edit-more">
                {dirty && saved?.text === text && <EditorToolbar pane={pane} onPane={setPane} />}
                {dirty && <Button disabled={checking || errors > 0 || saving} onClick={save}>Save Markdown on this computer</Button>}
                <StudioLink className="ks-btn" href={`/doc/${segments.join('/')}`}>Back to the document</StudioLink>
                {phone && !closed && <Button onClick={() => setClosed(true)}>Close review</Button>}
                {discardInMenu && discard}
                {!checks && <Button data-testid="rename-open" onClick={() => setRenameOpen(true)}>Rename</Button>}
                <p data-testid="frontmatter-status" data-valid={!checking && frontmatter === 0}>
                  {checking ? 'Checking details…' : frontmatter === 0 ? 'Details valid' : `Details: ${frontmatter} problem${frontmatter === 1 ? '' : 's'}`}
                </p>
                <Disclosure summary="Document metadata">
                  <p className="ks-editor__mono ks-editor__wrap" data-testid="editor-uri">{uri}</p>
                </Disclosure>
                {checks && comparison}
              </div>
            </Disclosure>
          </div>
          <EditorPanes
            excerpt={phone && pane === 'split' ? changes?.lines.find(line => line.op === 'add' && line.text.trim())?.text ?? '' : undefined}
            pane={pane}
            text={text}
            knownUris={knownUris}
            editor={<MarkdownEditor onFoldChange={setHiddenLines} initialText={initial} lint={lint} onChange={setText} onReady={onReady} complete={complete} />}
          />
        </div>

        <aside className="ks-editor__side ks-review" data-checks={checks} hidden={drawerOpen || closed}>
          <ReviewHeading checks={checks} close={() => setClosed(true)} />
          <div className="ks-review__body">
            {checks || !diagnostics.length || checking ? problems : (
              <p className="ks-checks-ok"><span aria-hidden>✓</span> No problems found in required checks</p>
            )}
            {!checking && checks && <p className="ks-muted">Fix {errors} error{errors === 1 ? '' : 's'} before you send this for review.</p>}
            <label className="ks-editor__label" htmlFor="ks-rationale">
              Why this change (required)
            </label>
            <Input
              id="ks-rationale"
              data-testid="propose-rationale"
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
              placeholder="Why this change"
            />
            {!checks && !excerptOnly && comparison}
            <p className="ks-muted">Others can edit meanwhile. Overlaps aren’t checked.</p>
            {proposal ? (
              <div className="ks-banner" role="status" data-testid="proposal-result">
                Proposal sent ({proposal.status}). The document is unchanged.{' '}
                <StudioLink href={`/proposals?id=${encodeURIComponent(proposal.id)}`}>Review proposal</StudioLink>
              </div>
            ) : null}
          </div>
          {!checking && !checks && diagnostics.length > 0 && problems}
          {proposalError ? (
            <div className="ks-notice" data-tone="danger" role="alert">
              Could not send for review {proposalError !== 'Request unavailable' && proposalError}
            </div>
          ) : null}
          <footer>
            <SendForReview onSend={propose} checking={checking} errors={errors} changed={!proposal || dirty} rationale={rationale} proposing={proposing} />
            {!discardInMenu && discard}
          </footer>
        </aside>
      </div>

      <RenameDialog open={renameOpen} onClose={() => setRenameOpen(false)} documentId={id} uri={uri} currentText={text} />
      {drawerOpen ? (
        <FrontmatterDrawer
          collection={collection}
          current={index.data?.byUri.get(uri)?.document}
          text={text}
          onClose={closeDetails}
          onApply={(next) => handle.current?.replaceAll(next)}
        />
      ) : null}
    </div>
  )
}
