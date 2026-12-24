'use client'

import { useState, type FormEvent, type ReactNode } from 'react'
import type { z } from 'zod'
import { INTENTS, type DebugSearchHit, type DebugSearchResponse, type Intent } from '@archwayai/kb-contract'
import { Chip, LifecycleChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { StudioLink, useAsync, useBases, useDocIndex, useKb } from '../kb/context.tsx'
import { useUrlState } from '../kb/url-state.ts'
import { DEFAULT_LENS_ID, LENS_PRESETS, lensPreset } from '../kb/lenses.ts'
import { estimateTokens } from '../kb/markdown.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import './retrieval.css'

type Hit = z.infer<typeof DebugSearchHit>
type Response = z.infer<typeof DebugSearchResponse>
type IntentValue = z.infer<typeof Intent>

/** The default retrieval stack these scores come from. */
const PIPELINE = 'BM25 + dense (voyage-4-nano 1024d) · RRF k=60 · max 2 chunks per document · no reranker'
const MAX_CHUNKS_PER_DOC = 2
const LIMIT = 20

const FILTER_LABEL: Record<keyof Response['filtered'], string> = {
  clearance: 'excluded: clearance',
  scope: 'excluded: scope_denied',
  lifecycle: 'excluded: superseded or inactive',
  validity: 'excluded: outside validity window',
}

interface Submitted {
  query: string
  intent: IntentValue
  lensId: string
}

function terms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1))]
}

function highlight(text: string, words: readonly string[]): ReactNode {
  if (words.length === 0) return text
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  return text.split(re).map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part))
}

function Stage({ stage, digits = 3 }: { stage: { rank: number; score: number } | null; digits?: number }) {
  if (!stage) return <span className="ks-dim">—</span>
  return (
    <span className="ks-stage">
      <span className="ks-stage__rank">#{stage.rank}</span>
      <span className="ks-dim">{stage.score.toFixed(digits)}</span>
    </span>
  )
}

/** Example questions for an empty query: answers[] from active documents, else their titles. */
export function exampleQuestions(rows: readonly { document: { answers: string[]; title: string; lifecycle: string } }[], max = 5): string[] {
  const out: string[] = []
  for (const r of rows) {
    if (r.document.lifecycle !== 'active') continue
    for (const a of r.document.answers) if (!out.includes(a) && out.length < max) out.push(a)
    if (out.length >= max) return out
  }
  for (const r of rows) if (r.document.lifecycle === 'active' && !out.includes(r.document.title) && out.length < max) out.push(r.document.title)
  return out
}

/** Why a focused document may be missing from the top hits, from what the index knows about it. */
export function focusMissReason(doc: { lifecycle: string; valid_until: string | null; clearance: string } | undefined, now: number): string {
  if (!doc) return 'It is outside your view, or the URI does not exist.'
  if (doc.lifecycle === 'superseded' || doc.lifecycle === 'retired') return `It is ${doc.lifecycle}: lifecycle filtering drops it before ranking.`
  if (doc.valid_until && Date.parse(doc.valid_until) < now) return 'Its validity window has ended, so it is filtered before ranking.'
  if (doc.clearance !== 'general') return `It is ${doc.clearance}: a narrower lens may filter it before ranking.`
  return 'It ranks below the top 20 for this query. Try words from its title or answers.'
}

type TabId = 'scores' | 'context'

export function RetrievalScreen() {
  const { client } = useKb()
  const index = useDocIndex()
  const [now] = useState(() => Date.now())
  const [url, setUrl] = useUrlState({ q: '', intent: 'both', lens: DEFAULT_LENS_ID, focus: '' })
  const submitted: Submitted = {
    query: url.q.trim(),
    intent: (INTENTS as readonly string[]).includes(url.intent) ? (url.intent as IntentValue) : 'both',
    lensId: lensPreset(url.lens).id,
  }
  const [draft, setDraft] = useState<{ for: string; text: string }>({ for: submitted.query, text: submitted.query })
  const query = draft.for === submitted.query ? draft.text : submitted.query
  const setQuery = (text: string) => setDraft({ for: submitted.query, text })
  const [tab, setTab] = useState<TabId>('scores')
  const [budget, setBudget] = useState(4000)

  const run = (next: Partial<Submitted>) => {
    const merged = { ...submitted, ...next }
    setUrl({ q: merged.query, intent: merged.intent, lens: merged.lensId })
  }
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    run({ query: query.trim() })
  }

  const key = JSON.stringify(submitted)
  const result = useAsync(async () => {
    if (!submitted.query) return null
    const lens = lensPreset(submitted.lensId).lens
    const req = { query: submitted.query, intent: submitted.intent, limit: LIMIT }
    const [current, baseline] = await Promise.all([
      client.debugSearch({ ...req, lens }),
      submitted.lensId === DEFAULT_LENS_ID ? null : client.debugSearch({ ...req, lens: lensPreset(DEFAULT_LENS_ID).lens }),
    ])
    return { current, baseline }
  }, key)
  const examples = index.status === 'ready' ? exampleQuestions(index.data.rows) : []
  const focusRow = url.focus && index.status === 'ready' ? index.data.byUri.get(url.focus) : undefined

  return (
    <div className="ks-page ks-debug">
      <h1 className="ks-page__title">Retrieval</h1>
      <p className="ks-page__dek">See why an agent gets the sections it gets: every stage score, the documents a principal cannot see, and the exact context pack it would receive.</p>

      <form className="ks-card ks-debug__controls" onSubmit={onSubmit} role="search">
        <div className="ks-debug__query">
          <label className="ks-visually-hidden" htmlFor="ks-debug-query">
            Query
          </label>
          <input id="ks-debug-query" className="ks-input" type="search" value={query} placeholder="Ask what an agent would ask…" onChange={(e) => setQuery(e.target.value)} data-testid="debug-query" />
          <div className="ks-segmented" role="group" aria-label="Intent">
            {INTENTS.map((i) => (
              <button key={i} type="button" aria-pressed={submitted.intent === i} onClick={() => run({ intent: i, query: query.trim() || submitted.query })}>
                {i}
              </button>
            ))}
          </div>
          <button type="submit" className="ks-btn ks-btn--primary" data-testid="debug-run">
            Run
          </button>
        </div>
        <fieldset className="ks-lenses">
          <legend className="ks-section-label">Principal lens</legend>
          <div className="ks-lenses__list">
            {LENS_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className="ks-lens"
                aria-pressed={submitted.lensId === p.id}
                data-testid={`lens-${p.id}`}
                onClick={() => run({ lensId: p.id, query: query.trim() || submitted.query })}
              >
                <strong>{p.label}</strong>
                <span className="ks-dim">{p.description}</span>
              </button>
            ))}
          </div>
        </fieldset>
      </form>

      {url.focus ? (
        <p className="ks-notice ks-debug__focus" data-testid="debug-focus">
          Debugging <strong>{focusRow?.document.title ?? url.focus}</strong> <span className="ks-mono ks-dim">{url.focus}</span>{' '}
          <button type="button" className="ks-linkbtn" onClick={() => setUrl({ focus: null })}>
            Clear
          </button>
        </p>
      ) : null}

      {!submitted.query ? (
        <section className="ks-card ks-debug__empty" aria-label="Example questions" data-testid="debug-examples">
          <h2 className="ks-section-label">Try a question</h2>
          <p className="ks-dim">Run a query to see each stage score. A few questions documents here say they answer:</p>
          <ul className="ks-debug__examples">
            {examples.length === 0 ? <li className="ks-dim">—</li> : null}
            {examples.map((q) => (
              <li key={q}>
                <button type="button" className="ks-linkbtn" onClick={() => run({ query: q })} data-testid="debug-example">
                  {q}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <>
          <UnderlineTabs<TabId>
            label="Retrieval view"
            tabs={[
              { id: 'scores', label: 'Stage scores' },
              { id: 'context', label: 'Context pack preview', testId: 'tab-context' },
            ]}
            value={tab}
            onChange={setTab}
          />
          {tab === 'scores' ? (
            result.status === 'loading' ? (
              <Loading label="Searching…" />
            ) : result.status === 'error' ? (
              <ErrorState error={result.error} onRetry={result.reload} />
            ) : result.data ? (
              <Scores
                current={result.data.current}
                baseline={result.data.baseline}
                query={submitted.query}
                lensLabel={lensPreset(submitted.lensId).label}
                focus={url.focus || null}
                focusMiss={url.focus ? focusMissReason(focusRow?.document, now) : null}
              />
            ) : null
          ) : (
            <ContextPack query={submitted.query} intent={submitted.intent} budget={budget} setBudget={setBudget} />
          )}
        </>
      )}
    </div>
  )
}

export function Scores({
  current,
  baseline,
  query,
  lensLabel,
  focus,
  focusMiss,
}: {
  current: Response
  baseline: Response | null
  query: string
  lensLabel: string
  focus: string | null
  focusMiss: string | null
}) {
  const bases = useBases()
  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()
  const words = terms(query)
  const top = current.hits[0]
  const podCounts = new Map<string, number>()
  for (const h of current.hits) podCounts.set(podOf(h.uri), (podCounts.get(podOf(h.uri)) ?? 0) + 1)
  const seen = new Set(current.hits.map((h) => h.chunk_id))
  const removed = baseline ? baseline.hits.filter((h) => !seen.has(h.chunk_id)) : []
  const perDoc = new Map<string, number>()
  for (const h of current.hits) perDoc.set(h.document_id, (perDoc.get(h.document_id) ?? 0) + 1)
  const docLink = (h: Hit) => `/doc/${uriSegments(h.uri).join('/')}#${h.anchor}`
  const focusHits = focus ? current.hits.filter((h) => h.uri === focus) : []
  const focusRank = focusHits[0] ? current.hits.indexOf(focusHits[0]) + 1 : null

  return (
    <div className="ks-debug__results">
      <div className="ks-debug__summary">
        <section className="ks-card" aria-label="Lens and pipeline">
          <h2 className="ks-section-label">Lens as served</h2>
          <p className="ks-debug__lens" data-testid="served-lens">
            <strong>{lensLabel}</strong> <span className="ks-mono ks-dim">{current.lens.principal}</span>
          </p>
          <div className="ks-chips">
            {current.lens.scopes.map((s) => (
              <Chip key={s} value={s} />
            ))}
            <Chip label="clearance" value={current.lens.clearance} />
          </div>
          <p className="ks-dim ks-debug__pipeline">{PIPELINE}</p>
        </section>
        <section className="ks-card" aria-label="Results">
          <h2 className="ks-section-label">Results</h2>
          <p className="ks-debug__count">
            <span data-metric>{current.hits.length}</span> <span className="ks-dim">hits across {podCounts.size} pod{podCounts.size === 1 ? '' : 's'}</span>
          </p>
          <div className="ks-chips" data-testid="hit-pods">
            {[...podCounts].map(([pod, n]) => (
              <Chip key={pod} label={labels.get(pod) ?? pod} value={n} tone="accent" title={pod} />
            ))}
          </div>
          <h3 className="ks-section-label ks-debug__sub">Filtered before ranking</h3>
          <ul className="ks-debug__filtered">
            {(Object.keys(FILTER_LABEL) as (keyof Response['filtered'])[]).map((k) => (
              <li key={k} data-testid={`filtered-${k}`} data-count={current.filtered[k]}>
                <span>{FILTER_LABEL[k]}</span>
                <span className="ks-num">{current.filtered[k].toLocaleString()}</span>
              </li>
            ))}
          </ul>
          <p className="ks-dim">Documents that matched the query, counted once each.</p>
        </section>
      </div>

      {focus ? (
        focusHits.length > 0 ? (
          <section className="ks-card ks-winner ks-debug__focused" data-testid="focused-hit" aria-label="Focused document">
            <h2 className="ks-section-label">Focused document</h2>
            <p>
              <strong>{focusHits[0]?.title}</strong> ranks <strong>#{focusRank}</strong> of {current.hits.length} for this query and lens.
            </p>
          </section>
        ) : (
          <section className="ks-card ks-debug__focused" data-testid="focused-miss" aria-label="Focused document">
            <h2 className="ks-section-label">Focused document</h2>
            <p>
              <strong>Not in top {LIMIT} for this query.</strong> <span className="ks-muted">{focusMiss}</span>
            </p>
          </section>
        )
      ) : null}

      {top ? (
        <section className="ks-card ks-winner" data-testid="winning-section" aria-label="Winning section">
          <h2 className="ks-section-label">Winning section</h2>
          <StudioLink href={docLink(top)} className="ks-winner__title">
            {top.title}
          </StudioLink>
          <p className="ks-dim ks-winner__crumb">{top.breadcrumb}</p>
          <p className="ks-winner__snippet">{highlight(top.snippet, words)}</p>
        </section>
      ) : (
        <div className="ks-state">No hits for this lens.</div>
      )}

      {removed.length > 0 ? (
        <section className="ks-card" aria-label="Removed by this lens">
          <h2 className="ks-section-label">
            Hidden from {lensLabel} <span className="ks-dim">vs {lensPreset(DEFAULT_LENS_ID).label} · {removed.length}</span>
          </h2>
          <ul className="ks-removed">
            {removed.slice(0, 12).map((h) => (
              <li key={h.chunk_id} data-testid="removed-hit">
                <span>{h.title}</span>
                <Chip value={podOf(h.uri)} />
                <span className="ks-dim">not in this principal&apos;s view</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="ks-table-wrap">
        <table className="ks-table ks-hits">
          <caption className="ks-visually-hidden">Per-stage scores for each hit</caption>
          <thead>
            <tr>
              <th scope="col">#</th>
              <th scope="col">Section</th>
              <th scope="col">Pod</th>
              <th scope="col">Lifecycle</th>
              <th scope="col" className="ks-num">
                BM25
              </th>
              <th scope="col" className="ks-num">
                Dense cosine
              </th>
              <th scope="col" className="ks-num">
                RRF fused
              </th>
              <th scope="col" className="ks-num">
                Rerank
              </th>
              <th scope="col">Chunk cap</th>
            </tr>
          </thead>
          <tbody>
            {current.hits.map((h, i) => {
              const n = perDoc.get(h.document_id) ?? 1
              return (
                <tr key={h.chunk_id} data-testid="hit-row" data-pod={podOf(h.uri)} data-winner={i === 0 ? 'true' : undefined} data-focused={focus && h.uri === focus ? 'true' : undefined}>
                  <td className="ks-num">{i + 1}</td>
                  <td className="ks-hits__section">
                    <StudioLink href={docLink(h)}>{h.title}</StudioLink>
                    <span className="ks-dim">{h.breadcrumb}</span>
                  </td>
                  <td>
                    <span className="ks-mono">{podOf(h.uri)}</span>
                  </td>
                  <td>
                    <LifecycleChip lifecycle={h.lifecycle} />
                  </td>
                  <td className="ks-num" data-testid="stage-bm25">
                    <Stage stage={h.stages.bm25} />
                  </td>
                  <td className="ks-num" data-testid="stage-dense">
                    <Stage stage={h.stages.dense} />
                  </td>
                  <td className="ks-num" data-testid="stage-rrf">
                    <Stage stage={h.stages.rrf} digits={4} />
                  </td>
                  <td className="ks-num" title="The default stack has no reranker">
                    <Stage stage={h.stages.rerank} />
                  </td>
                  <td>
                    <Chip value={`${n}/${MAX_CHUNKS_PER_DOC}`} tone={n >= MAX_CHUNKS_PER_DOC ? 'warning' : 'neutral'} title={n >= MAX_CHUNKS_PER_DOC ? 'Cap reached: later chunks of this document were dropped' : 'Under the per-document cap'} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function ContextPack({ query, intent, budget, setBudget }: { query: string; intent: IntentValue; budget: number; setBudget: (n: number) => void }) {
  const { client } = useKb()
  const pack = useAsync(() => client.hydrate({ task: query, intent, token_budget: budget }), JSON.stringify({ query, intent, budget }))
  return (
    <section className="ks-card ks-pack" aria-label="Context pack preview">
      <div className="ks-pack__head">
        <div>
          <h2 className="ks-section-label">archway-kb hydrate · context pack</h2>
          <p className="ks-dim">
            What <span className="ks-mono">kb_context</span> returns for “{query}” as your session sees it.
          </p>
        </div>
        <label className="ks-pack__budget">
          <span>Token budget</span>
          <input type="range" min={256} max={8000} step={256} value={budget} onChange={(e) => setBudget(Number(e.target.value))} aria-valuetext={`${budget} tokens`} />
          <span className="ks-num">{budget.toLocaleString()}</span>
        </label>
      </div>
      {pack.status === 'loading' ? <Loading label="Hydrating…" /> : null}
      {pack.status === 'error' ? <ErrorState error={pack.error} onRetry={pack.reload} /> : null}
      {pack.status === 'ready' ? (
        <>
          <div className="ks-meter" role="meter" aria-valuemin={0} aria-valuemax={pack.data.token_budget} aria-valuenow={pack.data.tokens_used} aria-label="Tokens used">
            <div className="ks-meter__fill" style={{ width: `${Math.min(100, (pack.data.tokens_used / pack.data.token_budget) * 100)}%` }} />
          </div>
          <p className="ks-pack__tokens" data-testid="context-tokens">
            <span data-metric>{pack.data.tokens_used.toLocaleString()}</span> / {pack.data.token_budget.toLocaleString()} tokens · {pack.data.items.length} sections · local estimate{' '}
            {pack.data.items.reduce((s, i) => s + estimateTokens(i.text), 0).toLocaleString()}
          </p>
          <ol className="ks-pack__items">
            {pack.data.items.map((item) => (
              <li key={item.chunk_id}>
                <div className="ks-chips">
                  <Chip value={item.why} tone="accent" />
                  <Chip value={item.lane} />
                  <span className="ks-mono ks-dim ks-pack__uri">{item.uri}</span>
                </div>
                <p className="ks-pack__crumb">{item.breadcrumb}</p>
                <pre className="ks-pack__text">{item.text}</pre>
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </section>
  )
}
