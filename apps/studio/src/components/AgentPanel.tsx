'use client'

import { Disclosure } from '@archwayai/ui/ui'
import { useEffect, useRef, useState } from 'react'
import { ErrorState } from './States.tsx'
import { Eye, X } from 'lucide-react'
import { readableWikilinks } from '../kb/paths.ts'
import { copyText } from '../kb/clipboard.ts'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, useLiveStatus, usePodScope } from '../kb/context.tsx'
import { loadEditorSource, sectionTokens } from '../kb/markdown.ts'
import { podLabels } from '../kb/pods.ts'

const PACK_BUDGET = 2000
const LIVE_LABEL = { connecting: 'Connecting', live: 'Live', indexing: 'Indexing', offline: 'Offline' } as const

/**
 * What an agent would get for the current document or pod, without any model call: the pod:// URI,
 * the exact source, and the hydrate context pack.
 */
export function KnowledgeAgentPanel({ inline, open: openProp, onClose: onCloseProp }: { inline?: boolean; open?: boolean; onClose?: () => void } = {}) {
  const { ui, setUi } = useKb()
  const open = openProp ?? ui.agent
  const onClose = onCloseProp ?? (() => setUi({ agent: false }))
  if (!open) return null
  return <Panel inline={!!inline} onClose={onClose} />
}

function Panel({ inline, onClose }: { inline: boolean; onClose: () => void }) {
  const { client, agent, ui, showToast, setQuestion } = useKb()
  const index = useDocIndex()
  const bases = useBases()
  const live = useLiveStatus()
  const { podScope } = usePodScope()
  const doc = agent.doc
  const [task, setTask] = useState(ui.task || doc?.title || '')
  const [submitted, setSubmitted] = useState(ui.task || doc?.title || '')
  const [copied, setCopied] = useState<string | null>(null)
  // Opening another document with the panel open starts its task over from that document.
  const docUri = doc?.uri ?? null
  const [taskFor, setTaskFor] = useState(docUri)
  if (taskFor !== docUri) {
    setTaskFor(docUri)
    setTask(doc?.title ?? '')
    setSubmitted(doc?.title ?? '')
    setCopied(null)
  }
  const panel = useRef<HTMLElement>(null)

  useEffect(() => {
    const restore = document.activeElement
    panel.current?.querySelector<HTMLElement>('button, a, input')?.focus()
    return () => {
      if (restore instanceof HTMLElement && restore.isConnected) restore.focus()
    }
  }, [])

  const pack = useAsync(() => (submitted.trim() ? client.hydrate({ task: submitted.trim(), token_budget: PACK_BUDGET }) : Promise.resolve(null)), `pack:${submitted}`)
  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()
  const scopedCount = podScope && index.status === 'ready' ? index.data.rows.filter((r) => r.uri.startsWith(`pod://${podScope}/`)).length : null

  const copyUri = async () => {
    if (!doc) return
    const ok = await copyText(doc.uri)
    setCopied(ok ? 'uri' : 'failed')
  }
  const copyForAgent = async () => {
    if (!doc) return
    const row = index.status === 'ready' ? index.data.byUri.get(doc.uri) : undefined
    if (!row) {
      showToast('The document is unavailable.')
      return
    }
    try {
      const source = await loadEditorSource(client, row.document.id)
      const text = source.origin === 'raw' ? source.markdown : `<!-- Rebuilt from sections: this server does not serve source files. -->\n${source.markdown}`
      const ok = await copyText(text)
      setCopied(ok ? (source.origin === 'raw' ? 'source' : 'composed') : 'failed')
    } catch {
      setCopied('failed')
      showToast("Couldn't read the document source.")
    }
  }

  const body = (
    <div className="ks-agent__body">
      <div className="ks-drawer__body">
        <section className="ks-agent__subject" aria-label="Subject">
          <Eye size={15} aria-hidden />
          <span>{doc ? `Looking at ${doc.title}` : podScope
            ? `${labels.get(podScope) ?? podScope} · ${scopedCount === null ? index.status === 'loading' ? 'Loading…' : 'Not known' : scopedCount.toLocaleString() + ' documents'}`
            : 'All collections'}</span>
        </section>

        {doc && <Disclosure summary="Document address"><code data-testid="agent-uri">{doc.uri}</code></Disclosure>}
        <div className="ks-agent__actions">
          <div>
            <button type="button" className="ks-btn" disabled={!doc} onClick={copyForAgent} data-testid="agent-copy">
              Copy the document
            </button>
            <button type="button" className="ks-btn" disabled={!doc} onClick={copyUri} data-testid="agent-copy-uri">
              Copy agent address
            </button>
          </div>
          {doc && <div>
            <StudioLink className="ks-btn" href={`/retrieval?focus=${encodeURIComponent(doc.uri)}`} onClick={() => { setQuestion(doc.title); onClose() }}>
              Search tests
            </StudioLink>
            <StudioLink className="ks-btn" href="/pods?connect=1" onClick={onClose}>Connect an agent</StudioLink>
          </div>}
        </div>
        {copied ? (
          <p className="ks-notice" role="status" data-tone={copied === 'failed' ? 'danger' : undefined}>
            {copied === 'uri'
              ? 'Copied the pod:// URI.'
              : copied === 'source'
                ? 'Copied the exact source file with its frontmatter.'
                : copied === 'composed'
                  ? 'Copied Markdown rebuilt from sections. This server does not serve source files, so empty headings are missing.'
                  : "Couldn't reach the clipboard."}
          </p>
        ) : null}

        <section aria-label="What an agent gets" className="ks-agent__pack">
          <h3>What an agent gets</h3>
          <p className="ks-muted">Preview sections you can read across collections.</p>
          {podScope ? <p className="ks-notice">Context packs read every collection you can access, not just {labels.get(podScope) ?? podScope}.</p> : null}
          {!submitted.trim() ? <p className="ks-dim">Enter a task to preview the matching sections.</p> : null}
          {pack.status === 'loading' && submitted.trim() ? <p className="ks-dim">Loading sections…</p> : null}
          {pack.status === 'error' ? (
            <ErrorState title="Could not load sections" error={pack.error} onRetry={pack.reload} />
          ) : null}
          {pack.status === 'ready' && pack.data ? (
            <>
              {task !== submitted && <p>Results for {submitted}</p>}
              {!pack.data.items.length ? <p>No sections for this task.</p> : <>
              <p className="ks-agent__tokens" data-testid="agent-pack-tokens">
                <span data-metric>{pack.data.tokens_used.toLocaleString()}</span> of {pack.data.token_budget.toLocaleString()} tokens · {pack.data.items.length.toLocaleString()}{' '}
                sections
              </p>
              <div className="ks-meter" role="meter" aria-valuemin={0} aria-valuemax={pack.data.token_budget} aria-valuenow={pack.data.tokens_used} aria-label="Tokens used">
                <div className="ks-meter__fill" style={{ width: `${Math.min(100, (pack.data.tokens_used / pack.data.token_budget) * 100)}%` }} />
              </div>
              <ol className="ks-agent__items">
                {pack.data.items.map((item, i) => {
                  const [name, ...headings] = item.breadcrumb.split(' > ')
                  const title = index.data?.byUri.get(item.uri)?.document.title || name || 'Read section'
                  return <li key={item.chunk_id}>
                    <details open={i === 0}><summary className="ks-agent__row">
                      <span>{title}<small className="block ks-muted">{headings.join(' › ') || (name !== title ? name : 'Overview')}</small></span>
                      <span className="ks-num">≈ {sectionTokens(item.text)}</span>
                    </summary>
                      <pre>{readableWikilinks(item.text)}</pre>
                      <Disclosure summary="For developers">
                        <span className="ks-mono ks-dim ks-agent__item-uri">{item.uri}</span>
                      </Disclosure>
                    </details>
                  </li>
                })}
              </ol>
              </>}
            </>
          ) : null}
        </section>

        <section aria-label="MCP" className="ks-agent__mcp">

          {(live.status !== 'live' || !doc) && <div className="ks-agent__live">
            <span className="ks-agent__status" data-status={live.status}>
              {LIVE_LABEL[live.status]}
            </span>
            {!doc && <StudioLink className="ks-btn" href="/pods?connect=1" onClick={onClose}>Connect an agent</StudioLink>}
          </div>}
          <Disclosure summary="For developers">
            Tools <span className="ks-mono">kb_search</span>, <span className="ks-mono">kb_read</span>, <span className="ks-mono">kb_context</span>,{' '}
            <span className="ks-mono">kb_propose_update</span>
          </Disclosure>
        </section>
      </div>
      <form
        className="ks-agent__task"
        onSubmit={(e) => {
          e.preventDefault()
          setSubmitted(task)
        }}
      >
        <label className="ks-visually-hidden" htmlFor="ks-agent-task">
          Task
        </label>
        <input id="ks-agent-task" className="ks-input" value={task} onChange={(e) => setTask(e.target.value)} placeholder="Describe a task" />
        <button type="submit" className="ks-btn ks-btn--primary" disabled={!task.trim()}>
          Preview
        </button>
      </form>
    </div>
  )
  if (inline) return body
  return (
    <aside
      ref={panel}
      className="ks-drawer ks-agent"
      role="dialog"
      aria-modal="false"
      aria-label="Agent view"
      data-testid="agent-panel"
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <header className="ks-drawer__head">
        <h2 className="ks-drawer__title">Agent view</h2>
        <button type="button" className="ks-iconbtn" aria-label="Close agent view" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      {body}
    </aside>
  )
}
