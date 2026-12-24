'use client'

import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { copyText } from '../kb/clipboard.ts'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, useLiveStatus, usePodScope } from '../kb/context.tsx'
import { loadEditorSource } from '../kb/markdown.ts'
import { podLabels } from '../kb/pods.ts'

const PACK_BUDGET = 2000
const LIVE_LABEL = { connecting: '—', live: 'Live', indexing: 'Indexing', offline: 'Offline' } as const

/**
 * What an agent would get for the current document or pod, without any model call: the pod:// URI,
 * the exact source, and the hydrate context pack.
 */
export function KnowledgeAgentPanel({ open: openProp, onClose: onCloseProp }: { open?: boolean; onClose?: () => void } = {}) {
  const { ui, setUi } = useKb()
  const open = openProp ?? ui.agent
  const onClose = onCloseProp ?? (() => setUi({ agent: false }))
  if (!open) return null
  return <Panel onClose={onClose} />
}

function Panel({ onClose }: { onClose: () => void }) {
  const { client, agent, showToast } = useKb()
  const index = useDocIndex()
  const bases = useBases()
  const live = useLiveStatus()
  const { podScope } = usePodScope()
  const doc = agent.doc
  const [task, setTask] = useState(doc?.title ?? '')
  const [submitted, setSubmitted] = useState(doc?.title ?? '')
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
    if (!row) return
    try {
      const source = await loadEditorSource(client, row.document.id)
      const text = source.origin === 'raw' ? source.markdown : `<!-- Rebuilt from sections: this server does not serve source files. -->\n${source.markdown}`
      const ok = await copyText(`Source: ${doc.uri}\n\n${text}`)
      setCopied(ok ? (source.origin === 'raw' ? 'source' : 'composed') : 'failed')
    } catch {
      setCopied('failed')
      showToast("Couldn't read the document source.")
    }
  }

  return (
    <aside ref={panel} className="ks-drawer ks-agent" role="dialog" aria-modal="false" aria-label="Agent view" data-testid="agent-panel" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <header className="ks-drawer__head">
        <h2 className="ks-drawer__title">Agent view</h2>
        <button type="button" className="ks-iconbtn" aria-label="Close agent view" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="ks-drawer__body">
        <section className="ks-agent__subject" aria-label="Subject">
          {doc ? (
            <>
              <p className="ks-agent__title">{doc.title}</p>
              <p className="ks-mono ks-dim ks-agent__uri" data-testid="agent-uri">
                {doc.uri}
              </p>
            </>
          ) : (
            <p className="ks-muted">
              {podScope ? `${labels.get(podScope) ?? podScope} · ${scopedCount === null ? '—' : scopedCount.toLocaleString()} documents` : 'All pods. Open a document to work with it.'}
            </p>
          )}
        </section>

        <div className="ks-agent__actions">
          <button type="button" className="ks-btn" disabled={!doc} onClick={copyUri} data-testid="agent-copy-uri">
            Copy pod:// URI
          </button>
          <button type="button" className="ks-btn" disabled={!doc} onClick={copyForAgent} data-testid="agent-copy">
            Copy for agent
          </button>
          {doc ? (
            <StudioLink className="ks-btn" href={`/retrieval?q=${encodeURIComponent(doc.title)}&focus=${encodeURIComponent(doc.uri)}`} onClick={onClose}>
              Debug in Retrieval →
            </StudioLink>
          ) : null}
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

        <section aria-label="Context pack preview" className="ks-agent__pack">
          <h3 className="ks-section-label">Context pack preview</h3>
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
            <input id="ks-agent-task" className="ks-input" value={task} onChange={(e) => setTask(e.target.value)} placeholder="Describe the agent's task" />
            <button type="submit" className="ks-btn">
              Hydrate
            </button>
          </form>
          {podScope ? <p className="ks-notice">Context packs read every pod in your lens, not just {labels.get(podScope) ?? podScope}.</p> : null}
          {!submitted.trim() ? <p className="ks-dim">Enter a task to preview what kb_context returns.</p> : null}
          {pack.status === 'loading' && submitted.trim() ? <p className="ks-dim">Hydrating…</p> : null}
          {pack.status === 'error' ? (
            <p className="ks-notice" data-tone="danger" role="alert">
              {pack.error.message}
            </p>
          ) : null}
          {pack.status === 'ready' && pack.data ? (
            <>
              <p className="ks-agent__tokens" data-testid="agent-pack-tokens">
                <span data-metric>{pack.data.tokens_used.toLocaleString()}</span> / {pack.data.token_budget.toLocaleString()} tokens · {pack.data.items.length.toLocaleString()} sections
              </p>
              <div className="ks-meter" role="meter" aria-valuemin={0} aria-valuemax={pack.data.token_budget} aria-valuenow={pack.data.tokens_used} aria-label="Tokens used">
                <div className="ks-meter__fill" style={{ width: `${Math.min(100, (pack.data.tokens_used / pack.data.token_budget) * 100)}%` }} />
              </div>
              <ol className="ks-agent__items">
                {pack.data.items.map((item) => (
                  <li key={item.chunk_id}>
                    <span className="ks-agent__crumb">{item.breadcrumb}</span>
                    <span className="ks-mono ks-dim ks-agent__item-uri">{item.uri}</span>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
        </section>

        <section aria-label="MCP" className="ks-agent__mcp">
          <h3 className="ks-section-label">MCP</h3>
          <p className="ks-muted">
            Knowledge API <span className="ks-status-pill" data-status={live.status}>{LIVE_LABEL[live.status]}</span> · tools <span className="ks-mono">kb_search</span>, <span className="ks-mono">kb_read</span>, <span className="ks-mono">kb_context</span>,{' '}
            <span className="ks-mono">kb_propose_update</span>
          </p>
          <StudioLink href="/pods#connect" onClick={onClose}>
            Connect an agent →
          </StudioLink>
        </section>
      </div>
    </aside>
  )
}
