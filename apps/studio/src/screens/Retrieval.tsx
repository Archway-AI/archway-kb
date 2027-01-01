'use client'

import { Search } from 'lucide-react'
import { calendarDate, DateField } from '../components/DateField.tsx'
import { Checkbox, Disclosure } from '@archwayai/ui/ui'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { z } from 'zod'
import { CLEARANCES, INTENTS, type DebugSearchHit, type DebugSearchResponse, type Intent } from '@archwayai/kb-contract'
import { Chip, LifecycleChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, usePodScope, usePods } from '../kb/context.tsx'
import type { KbClient } from '../kb/client.ts'
import { useStudioLocation } from '../kb/navigation.tsx'
import { useUrlState } from '../kb/url-state.ts'
import { DEFAULT_LENS_ID, LENS_PRESETS, lensPreset, type Lens } from '../kb/lenses.ts'
import { sectionTokens } from '../kb/markdown.ts'
import { MetricStrip } from '@archwayai/ui/ui'
import { ScopeSwitcher, ToolbarSelect } from '../components/StudioShell.tsx'
import { podOf, readableWikilinks, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import { telemetryWindow } from '../kb/telemetry.ts'
import { AS_OF_CAPTION, asOfIso, diffAsOfHits, extractValidityMarks, nearestMark, type ValidityMark } from '../kb/time-travel.ts'
import { TelemetryPanel } from './RetrievalTelemetry.tsx'
import './retrieval.css'

type Hit = z.infer<typeof DebugSearchHit>
type Response = z.infer<typeof DebugSearchResponse>
type IntentValue = z.infer<typeof Intent>

/** The default retrieval stack these scores come from. */
const PIPELINE = 'BM25 + dense (voyage-4-nano 1024d) · RRF k=60 · max 2 chunks per document · no reranker'
const RANK_LABELS = ['BM25 rank', 'Meaning rank', 'Combined rank']
const MAX_CHUNKS_PER_DOC = 2
const LIMIT = 20

const FILTER_LABEL: Record<keyof Response['filtered'], string> = {
  clearance: 'Above their access',
  scope: 'Outside their scope',
  lifecycle: 'Replaced or retired',
  validity: 'Not in force today',
}

interface Submitted {
  query: string
  intent: IntentValue
  lensId: string
}

/** The lens id for a lens built from clearance, scope and pod chips. */
export const CUSTOM_LENS_ID = 'custom'

const list = (v: string) => [...new Set(v.split(',').map((s) => s.trim()).filter(Boolean))].sort()

/** The Custom lens from URL state, or null when it names no scope yet. */
export function customLens(clearance: string, scopes: string): Lens | null {
  const s = list(scopes)
  if (s.length === 0) return null
  return { principal: 'custom', scopes: s, clearance: (CLEARANCES as readonly string[]).includes(clearance) ? (clearance as Lens['clearance']) : 'general' }
}

/** `+N entered · -M left · K rank changes`, or null when nothing differs. */
export function asOfDiffText(diff: { entered: unknown[]; left: unknown[]; rankChanges: unknown[] }): string | null {
  const k = diff.rankChanges.length
  if (!diff.entered.length && !diff.left.length && !k) return null
  return `+${diff.entered.length} entered · -${diff.left.length} left · ${k} rank change${k === 1 ? '' : 's'}`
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
  return <span title={`Rank ${stage.rank}`}>{stage.score.toFixed(digits)}</span>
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
  return 'Absence from the top 20 does not explain why. Try words from its title or answers.'
}

type TabId = 'scores' | 'pack' | 'telemetry'
const TABS: readonly TabId[] = ['scores', 'pack', 'telemetry']

export function RetrievalScreen() {
  const { client, question, setQuestion } = useKb()
  useEffect(() => () => setQuestion(''), [setQuestion])
  const index = useDocIndex()
  const pods = usePods()
  const { podScope } = usePodScope()
  const [now] = useState(() => Date.now())
  const [url, setUrl] = useUrlState({ q: '', intent: 'both', lens: DEFAULT_LENS_ID, focus: '', as_of: '', type: '', tab: 'scores', window: '7d', tool: '', clearance: 'general', scopes: '' })
  const incoming = useStudioLocation().search.get('q')
  useEffect(() => {
    if (incoming === null) return
    setQuestion(incoming)
    // Let the router install its history listener before replacing the initial URL.
    const clear = window.setTimeout(() => setUrl({ q: null }), 0)
    return () => window.clearTimeout(clear)
  }, [incoming, setQuestion, setUrl])
  const isCustom = url.lens === CUSTOM_LENS_ID
  const custom = isCustom ? customLens(url.clearance, url.scopes) : null
  const submitted: Submitted = {
    query: (incoming ?? question).trim(),
    intent: (INTENTS as readonly string[]).includes(url.intent) ? (url.intent as IntentValue) : 'both',
    lensId: isCustom ? CUSTOM_LENS_ID : lensPreset(url.lens).id,
  }
  const asOf = asOfIso(url.as_of)
  const tab: TabId = (TABS as readonly string[]).includes(url.tab) ? (url.tab as TabId) : 'scores'
  const [draft, setDraft] = useState<{ for: string; text: string }>({ for: submitted.query, text: submitted.query })
  const query = draft.for === submitted.query ? draft.text : submitted.query
  const setQuery = (text: string) => setDraft({ for: submitted.query, text })
  const queryInput = useRef<HTMLInputElement>(null)
  const focusReplay = useRef(false)
  const tryQuestion = (text: string) => {
    // Replaying the same search must also replace an edit that was never submitted.
    setDraft({ for: text.trim(), text })
    setQuestion(text)
    focusReplay.current = true
  }
  useEffect(() => {
    if (tab === 'scores' && focusReplay.current) {
      focusReplay.current = false
      queryInput.current?.focus()
    }
  }, [tab])
  const [budget, setBudget] = useState(4000)

  const run = (next: Partial<Submitted>) => {
    const merged = { ...submitted, ...next }
    setQuestion(merged.query)
    setUrl({ q: null, intent: merged.intent, lens: merged.lensId })
  }
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    run({ query: query.trim() })
  }

  const rows = index.status === 'ready' ? index.data.rows : []
  const scopedRows = podScope ? rows.filter((r) => podOf(r.uri) === podScope) : rows
  const types = [...new Set(scopedRows.map((r) => r.document.type))].sort()
  const marks = extractValidityMarks(scopedRows)
  const activeLens = isCustom ? custom : lensPreset(submitted.lensId).lens
  const lensLabel = isCustom ? 'Custom' : lensPreset(submitted.lensId).label

  const key = JSON.stringify({ submitted, asOf, type: url.type, podScope, custom })
  const result = useAsync(async () => {
    if (!submitted.query || !activeLens) return null
    const req = {
      query: submitted.query,
      intent: submitted.intent,
      limit: LIMIT,
      ...(podScope ? { pods: [podScope] } : {}),
      ...(url.type ? { types: [url.type] } : {}),
    }
    const [current, baseline, present] = await Promise.all([
      client.debugSearch({ ...req, lens: activeLens, ...(asOf ? { as_of: asOf } : {}) }),
      submitted.lensId === DEFAULT_LENS_ID ? null : client.debugSearch({ ...req, lens: lensPreset(DEFAULT_LENS_ID).lens, ...(asOf ? { as_of: asOf } : {}) }),
      asOf ? client.debugSearch({ ...req, lens: activeLens }) : null,
    ])
    return { current, baseline, present }
  }, key)
  const searching = tab !== 'pack' && !!submitted.query && !!activeLens && result.status === 'loading'
  const examples = index.status === 'ready' ? exampleQuestions(scopedRows, 3) : []
  const focusRow = url.focus && index.status === 'ready' ? index.data.byUri.get(url.focus) : undefined
  const podSlugs = pods.status === 'ready' ? pods.data.pods.map((p) => p.slug) : []
  const scopeOptions = [...new Set(rows.map((r) => r.document.scope))].sort()

  return (
    <div className="ks-page ks-debug">
      <h1 className="ks-page__title">Search tests</h1>


      <UnderlineTabs<TabId>
        label="Retrieval view"
        tabs={[
          { id: 'scores', label: 'Results' },
          { id: 'pack', label: 'What an agent gets', testId: 'tab-context' },
          { id: 'telemetry', label: 'Past questions', testId: 'tab-telemetry' },
        ]}
        value={tab}
        onChange={(t) => setUrl({ tab: t })}
      />

      {tab === 'telemetry' ? (
        <TelemetryPanel onTry={tryQuestion} window={telemetryWindow(url.window)} tool={url.tool} pod={podScope} onWindow={(w) => setUrl({ window: w })} onTool={(t) => setUrl({ tool: t || null })} />
      ) : (
        <>
          <form className="ks-debug__controls" onSubmit={onSubmit} role="search">
            <div className="ks-debug__query">
              <label className="ks-debug__field">
                <Search aria-hidden size={15} />
                <span className="ks-visually-hidden">Query</span>
                <input ref={queryInput} id="ks-debug-query" className="ks-input" type="search" autoComplete="off" value={query} placeholder="Ask what an agent would ask…" onChange={(e) => setQuery(e.target.value)} data-testid="debug-query" />
              </label>
              {tab === 'pack' && (
                <ToolbarSelect className="ks-room" aria-label="Room" value={String(budget)} onValueChange={value => setBudget(Number(value))}
                  options={ROOM_OPTIONS} />
              )}
              <button type="submit" className="ks-btn ks-btn--primary" data-testid="debug-run" disabled={searching || !query.trim() || (tab === 'scores' && !activeLens)}>
                {searching ? 'Searching…' : tab === 'pack' ? 'Preview' : 'Search'}
              </button>
            </div>
            <div className="ks-debug__filters">
              {tab === 'pack' && <span className="ks-muted">Uses your access across collections. Search test roles and type filters do not apply.</span>}
              {tab === 'scores' && (
                <label className="ks-debug__filter">
                  <ToolbarSelect aria-label="Ask as" value={submitted.lensId}
                    options={[...LENS_PRESETS.map(p => ({value:p.id, label:p.label})), {value:CUSTOM_LENS_ID,label:'Custom'}]}
                    onValueChange={lensId => {
                      if (lensId !== CUSTOM_LENS_ID) return run({ lensId, query: query.trim() || submitted.query })
                      setQuestion(query.trim() || submitted.query)
                      setUrl({ lens: lensId, q: null, scopes: url.scopes || scopeOptions[0] || 'company' })
                    }} />
                </label>
              )}
              <label className="ks-debug__filter">
                <ToolbarSelect aria-label="Look in" value={submitted.intent}
                  options={INTENTS.map(value => ({ value, label: value === 'both' ? 'Rules and evidence' : value === 'law' ? 'Rules' : 'Evidence' }))}
                  onValueChange={v => run({ intent: v as IntentValue, query: query.trim() || submitted.query })} />
              </label>
              {tab === 'scores' && <div className="ks-controls">
                <ScopeSwitcher />
                <ToolbarSelect aria-label="Type" value={url.type || '*'} onValueChange={v => setUrl({type:v === '*' ? null : v})}
                  options={[{value:'*',label:'All types'}, ...[...new Set([...types, ...(url.type ? [url.type] : [])])].map(value => ({value,label:value}))]} />
              </div>}
              <AsOfControl value={url.as_of} marks={marks} onChange={(v) => setUrl({ as_of: v || null })} />
            </div>
            {tab === 'scores' && isCustom ? (
                <CustomLensBuilder
                  clearance={url.clearance}
                  scopes={list(url.scopes)}
                  showScopes={result.status !== 'ready' || !result.data}
                  scopeOptions={scopeOptions}
                  podSlugs={podSlugs}
                  onChange={(patch) => setUrl(patch)}
                />
              ) : null}
          </form>

          {url.focus ? (
            <p className="ks-notice ks-debug__focus" data-tone="warning" data-testid="debug-focus">
              <span>{focusRow?.document.title ?? (index.status === 'loading' ? 'Loading…' : url.focus)}
              {result.data && !result.data.current.hits.some(hit => hit.uri === url.focus) && ` is outside the top ${LIMIT} for this search`}</span>
              <button type="button" className="ks-btn" onClick={() => setUrl({ focus: null })}>
                Clear focus
              </button>
            </p>
          ) : null}

          {!submitted.query ? (
            <section className="ks-card ks-debug__empty" aria-label="Example questions" data-testid="debug-examples">
              <h2>Try a question</h2>
              <ul className="ks-debug__examples">
                {examples.length === 0 ? <li className="ks-dim">Not known</li> : null}
                {examples.map((q) => (
                  <li key={q} className="ks-choice">
                    <div>{q}<br /><small className="ks-muted">{scopedRows.find(r => r.document.answers.includes(q))?.document.title}</small></div>
                    <button type="button" className="ks-btn"  onClick={() => run({ query: q })} data-testid="debug-example">
                      Search
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : tab === 'scores' ? (
            !activeLens ? (
              <div className="ks-state">Choose at least one audience. Search uses only permissions you already have.</div>
            ) : result.status === 'loading' ? (
              <SearchState onRetry={result.reload} />
            ) : result.status === 'error' ? (
              <SearchState failure={<ErrorState title="Could not run the search" error={result.error} onRetry={result.reload} />} />
            ) : result.data ? (
              <>
                {asOf && result.data.present ? <AsOfDiffBanner asOf={asOf} now={result.data.present.hits} then={result.data.current.hits} /> : null}
                <Scores
                  current={result.data.current}
                  baseline={result.data.baseline}
                  query={submitted.query}
                  lensLabel={lensLabel}
                  focus={url.focus || null}
                  focusMiss={url.focus ? focusMissReason(focusRow?.document, asOf ? Date.parse(asOf) : now) : null}
                  historical={!!asOf} custom={isCustom ? list(url.scopes) : null}
                />
              </>
            ) : null
          ) : (
            <ContextPack query={submitted.query} intent={submitted.intent} budget={budget} onBudget={setBudget} asOf={asOf} />
          )}
        </>
      )}
    </div>
  )
}

/** Date input, Now, and a scrubber that snaps to the days validity windows open or close. */
export function AsOfControl({ value, marks, onChange }: { value: string; marks: readonly ValidityMark[]; onChange: (v: string) => void }) {
  const iso = asOfIso(value)
  const at = iso ? nearestMark(marks, iso) : -1
  const snap = (i: number) => {
    const m = marks[Math.max(0, Math.min(marks.length - 1, i))]
    if (m) onChange(m.date)
  }
  return (
    <Disclosure className="ks-date" data-testid="as-of" summary={<><span className="ks-muted">As of</span> {iso ? calendarDate(iso,false) : 'Today'}</>}>
      <div className="ks-asof">
        <label className="ks-debug__filter">
          <span className="ks-dim">As of</span>
          <DateField placeholder="Today" value={iso ? iso.slice(0, 10) : ''} onChange={(e) => onChange(e.target.value)} data-testid="as-of-date" />
        </label>
        {marks.length > 0 ? (
          <div className="ks-asof__scrub">
            <button type="button" className="ks-btn" aria-label="Previous validity change" disabled={iso !== null && at <= 0} onClick={() => snap(iso ? at - 1 : marks.length - 1)} data-testid="as-of-prev">
              Previous change
            </button>
            <input
              type="range"
              style={{ background: `linear-gradient(to right, var(--ds-success) ${100 * (at < 0 ? 1 : at / Math.max(1, marks.length - 1))}%, var(--ds-line) 0)` }}
              min={0}
              max={marks.length - 1}
              step={1}
              value={at < 0 ? marks.length - 1 : at}
              onChange={(e) => snap(Number(e.target.value))}
              aria-label="Validity changes"
              aria-valuetext={iso ? iso.slice(0, 10) : 'now'}
              data-testid="as-of-scrubber"
            />
            <button type="button" className="ks-btn" aria-label="Next validity change" disabled={iso === null || at >= marks.length - 1} onClick={() => snap(at + 1)} data-testid="as-of-next">
              Next change
            </button>
            <span className="ks-visually-hidden">{marks.length} change{marks.length === 1 ? '' : 's'}</span>
          </div>
        ) : null}
        <button type="button" className="ks-btn" aria-pressed={!iso} onClick={() => onChange('')} data-testid="as-of-now">
          Now
        </button>
      </div>
      <p className="ks-dim ks-debug__caption" data-testid="as-of-caption">
        {AS_OF_CAPTION}
      </p>
    </Disclosure>
  )
}

function AsOfDiffBanner({ asOf, now, then }: { asOf: string; now: readonly Hit[]; then: readonly Hit[] }) {
  const diff = diffAsOfHits(now, then)
  const summary = asOfDiffText(diff)
  if (!summary) return null
  return (
    <section className="ks-notice ks-asof__diff" data-testid="as-of-diff" aria-label="Now versus then">
      <p>
        <strong>As of {calendarDate(asOf)} vs now</strong> <span data-testid="as-of-diff-summary">{summary}</span>
      </p>
      {diff.entered.length + diff.left.length + diff.rankChanges.length > 0 ? (
        <ul className="ks-asof__changes">
          {diff.entered.map((h) => (
            <li key={`in-${h.uri}`} data-testid="as-of-entered">
              + {h.title}
            </li>
          ))}
          {diff.left.map((h) => (
            <li key={`out-${h.uri}`} data-testid="as-of-left">
              − {h.title}
            </li>
          ))}
          {diff.rankChanges.map((c) => (
            <li key={`rank-${c.uri}`} data-testid="as-of-rank">
              {c.title}: #{c.nowRank} now, #{c.thenRank} then
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}

function CustomLensBuilder({
  showScopes,
  clearance,
  scopes,
  scopeOptions,
  podSlugs,
  onChange,
}: {
  clearance: string
  showScopes: boolean
  scopes: readonly string[]
  scopeOptions: readonly string[]
  podSlugs: readonly string[]
  onChange: (patch: { clearance?: string; scopes?: string | null }) => void
}) {
  const audience = (scope: string) => {
    const [kind, id] = scope.split(':')
    const name = (id || scope).replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
    if (kind === 'personal') return name + ' (personal)'
    if (kind === 'team' && options.includes(id ?? '')) return name + ' team'
    return name
  }
  const options = [...new Set([...scopeOptions, ...podSlugs.map((p) => `team:${p}`), ...scopes])].sort()
  const toggle = (s: string) => {
    const next = scopes.includes(s) ? scopes.filter((x) => x !== s) : [...scopes, s]
    onChange({ scopes: next.length ? [...next].sort().join(',') : null })
  }
  return (
    <div className="ks-customlens" data-testid="custom-lens">
      <label className="ks-debug__filter">
        <ToolbarSelect aria-label="Access level" value={clearance} onValueChange={value => onChange({clearance:value})} options={CLEARANCES.map(value => ({value,label:value.charAt(0).toUpperCase()+value.slice(1)}))} data-testid="custom-clearance" />
      </label>
      <div className="ks-chips" role="group" aria-label="Scopes">
        {options.map((s) => (
          <label key={s} className="ks-choice">
            <Checkbox checked={scopes.includes(s)} onCheckedChange={() => toggle(s)} data-testid="custom-scope" />
            {audience(s)}
          </label>
        ))}
      </div>
      {showScopes && <Disclosure summary="For developers">{scopes.join(', ')}</Disclosure>}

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
  historical,
  custom,
}: {
  historical?: boolean
  custom?: readonly string[] | null
  current: Response
  baseline: Response | null
  query: string
  lensLabel: string
  focus: string | null
  focusMiss: string | null
}) {
  const bases = useBases()
  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()
  const { podScope } = usePodScope()
  const words = terms(query)
  const top = current.hits[0]
  const podCounts = new Map<string, number>()
  for (const h of current.hits) podCounts.set(podOf(h.uri), (podCounts.get(podOf(h.uri)) ?? 0) + 1)
  const seen = new Set(current.hits.map((h) => h.chunk_id))
  const removed = baseline ? baseline.hits.filter((h) => !seen.has(h.chunk_id)) : []
  const perDoc = new Map<string, number>()
  for (const h of current.hits) perDoc.set(h.document_id, (perDoc.get(h.document_id) ?? 0) + 1)
  const docLink = (h: Hit) => `/doc/${uriSegments(h.uri).join('/')}#${h.anchor}`
  const focusRank = current.hits.findIndex(h => h.uri === focus) + 1

  const technical = (
      <Disclosure summary="For developers">
        {top && <p data-testid="winning-section"><strong>{top.title}</strong> · {highlight(top.snippet, words)}</p>}
        {custom && <p>Requested scopes · {custom.join(', ')}</p>}
        <p data-testid="served-lens">{lensLabel} · {current.lens.principal}</p>
        {focus && <p>{focusRank ? `Focused document ranks #${focusRank} of ${current.hits.length}.` : focusMiss}</p>}
        <div className="ks-chips">
          <Chip label="Collections" value={podScope ? labels.get(podScope) ?? podScope : 'All available'} />
          {current.lens.scopes.map((s) => (
            <Chip key={s} label="Scope" value={s} />
          ))}
          <Chip label="Clearance" value={current.lens.clearance} />
        </div>
        <p className="ks-dim ks-debug__pipeline">{PIPELINE}</p>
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
        <p className="ks-dim">Among up to 200 matching sections before ranking.</p>
        <div className="ks-table-wrap">
          <table className="ks-table ks-stacked">
            <thead><tr>{['Place', ...RANK_LABELS, 'Rerank', 'Per document'].map(h => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>{current.hits.map((h,i) => (
              <tr key={h.chunk_id}>
                <td data-label="Place">{i + 1}</td>
                {[h.stages.bm25, h.stages.dense, h.stages.rrf].map((stage,j) => <td data-label={RANK_LABELS[j]} key={j}>{stage ? '#' + stage.rank : '—'}</td>)}
                <td data-label="Rerank"><Stage stage={h.stages.rerank} /></td>
                <td data-label="Per document">{perDoc.get(h.document_id)}/{MAX_CHUNKS_PER_DOC}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      {removed.length > 0 ? (
        <section className="ks-card" aria-label="Removed by this lens">
          <h2 className="ks-section-label">
            Outside the top results for {lensLabel} <span className="ks-dim">vs {lensPreset(DEFAULT_LENS_ID).label} · {removed.length}</span>
          </h2>
          <ul className="ks-removed">
            {removed.slice(0, 12).map((h) => (
              <li key={h.chunk_id} data-testid="removed-hit">
                <span>{h.title}</span>
                <Chip value={podOf(h.uri)} />
                <span className="ks-dim">absent from these results</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      </Disclosure>
  )
  return (
    <div className="ks-debug__results">
      {custom && <p className="ks-muted">Choose at least one audience. Search uses only permissions you already have.</p>}
      {current.filtered.scope > 0 && <p>Outside their scope · {current.filtered.scope} left out before ranking</p>}
      {custom && technical}
      <MetricStrip label="Search results" items={[
        { label: 'Results', value: `${current.hits.length}${current.hits.length >= LIMIT ? '+' : ''}`, caption: <span className="ks-metric-caption">From {podCounts.size} collection{podCounts.size === 1 ? '' : 's'} · Up to {LIMIT} shown</span> },
        ...(['clearance', 'lifecycle', 'validity'] as const).map(k => ({ label: historical && k === 'validity' ? 'Not in force' : FILTER_LABEL[k], value: current.filtered[k] ?? '—', caption: <span className="ks-metric-caption">Left out</span> })),
      ]} />
      <div className="ks-table-wrap">
        <table className="ks-table ks-stacked ks-hits">
          <caption className="ks-visually-hidden">Per-stage scores for each hit</caption>
          <HitColumns />
          <tbody>
            {!top && <tr><td colSpan={7}>No results with these filters. Change the words or widen the search.</td></tr>}
            {current.hits.map((h, i) => {
              return (
                <tr key={h.chunk_id} data-testid="hit-row" data-pod={podOf(h.uri)} data-winner={i === 0 ? 'true' : undefined} data-focused={focus && h.uri === focus ? 'true' : undefined}>
                  <td data-label="Place" className="ks-num">{i + 1}</td>
                  <td className="ks-hits__section">
                    <StudioLink href={docLink(h)}>{h.title}</StudioLink>
                    <span className="ks-dim">{h.breadcrumb.split(' > ').at(-1)}</span>
                  </td>
                  <td data-label="Collection">
                    {labels.get(podOf(h.uri)) ?? podOf(h.uri)}
                  </td>
                  <td data-label="Status">
                    <LifecycleChip lifecycle={h.lifecycle} />
                  </td>
                  <td data-label="Word match" className="ks-num" data-testid="stage-bm25">
                    <Stage stage={h.stages.bm25} />
                  </td>
                  <td data-label="Meaning match" className="ks-num" data-testid="stage-dense">
                    <Stage stage={h.stages.dense} />
                  </td>
                  <td data-label="Combined" className="ks-num" data-testid="stage-rrf">
                    <Stage stage={h.stages.rrf} digits={4} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {!custom && technical}
    </div>
  )
}

const ROOM_OPTIONS = [...Array.from({ length: 31 }, (_, i) => (i + 1) * 256), 4000, 8000]
  .sort((a, b) => a - b)
  .map(tokens => ({ value: String(tokens), label: `Room · ${tokens.toLocaleString()} tokens` }))

type PackRequest = { query: string; intent: IntentValue; budget: number; asOf: string | null }

/** The `kb_context` call behind the pack tab, honouring the active `as_of` like the search tab does. */
export function loadContextPack(client: Pick<KbClient, 'hydrate'>, { query, intent, budget, asOf }: PackRequest) {
  return client.hydrate({ task: query, intent, token_budget: budget, ...(asOf ? { as_of: asOf } : {}) })
}

/** `useAsync` key for the pack: any input change, `as_of` included, refetches. */
export const contextPackKey = ({ query, intent, budget, asOf }: PackRequest) => JSON.stringify({ query, intent, budget, asOf })

function ContextPack({ onBudget, ...req }: PackRequest & { onBudget: (value: number) => void }) {
  const { budget } = req
  const { client } = useKb()
  const [selected, setSelected] = useState('')
  const pack = useAsync(() => loadContextPack(client, req), contextPackKey(req))
  const section = pack.status === 'ready' ? pack.data.items.find(item => item.chunk_id === selected) : undefined
  const preview = section && readableWikilinks(section.text)
  const index = useDocIndex()
  const pods = usePods()
  const labels = podLabels(pods.status === 'ready' ? pods.data.pods : [])
  return (
    <section className="ks-pack" aria-label="What an agent gets">
      <div className="ks-pack__layout">
        <aside className="ks-card">
          <h3>{pack.status === 'ready' ? `${pack.data.tokens_used.toLocaleString()} of ${pack.data.token_budget.toLocaleString()} tokens` : 'Room for ' + budget.toLocaleString() + ' tokens'}</h3>
          {pack.status === 'ready' && <div className="ks-pack__room"><span>Room</span>{budget.toLocaleString()} tokens</div>}
          <input className="ks-pack__budget" type="range" aria-label="Room" min={0} max={ROOM_OPTIONS.length - 1}
            value={ROOM_OPTIONS.findIndex(option => option.value === String(budget))}
            onChange={e => onBudget(Number(ROOM_OPTIONS[e.target.valueAsNumber]!.value))}
            aria-valuetext={`${budget.toLocaleString()} tokens`} />
          <span className="ks-dim">256 to 8,000 tokens</span>
          {pack.status === 'error' && <p>Usage unavailable</p>}
          {pack.status === 'ready' && <meter className="w-full" aria-label="Usage" value={pack.data.tokens_used} max={pack.data.token_budget} />}
          {pack.status === 'ready' && <p className="ks-pack__tokens" data-testid="context-tokens">
            <span data-metric role="meter" aria-label="Tokens used" aria-valuemin={0}
              aria-valuemax={pack.data.token_budget} aria-valuenow={pack.data.tokens_used}>{pack.data.tokens_used.toLocaleString()}</span> tokens used · {pack.data.items.length} sections{pack.data.items.length > 0 && ` from ${new Set(pack.data.items.map(item => item.uri)).size} documents`}
          </p>}
        </aside>
        {pack.status === 'loading' && <Loading onRetry={pack.reload} label="Loading sections…" />}
        {pack.status !== 'loading' && <div className="ks-pack__sections">
          <div className="ks-table-wrap"><table className="ks-table ks-stacked">
            <thead><tr>{['', 'Section, in the order given', 'Collection', 'Tokens'].map(h => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>{pack.status === 'ready' && pack.data.items.map((item,i) => (
              <tr key={item.chunk_id}>
                <td data-label="Place">{i + 1}</td>
                <td><button type="button" className="ks-section-button" aria-expanded={selected === item.chunk_id} onClick={() => setSelected(selected === item.chunk_id ? '' : item.chunk_id)}>
                  {index.data?.byUri.get(item.uri)?.document.title ?? item.breadcrumb?.split(' > ')[0] ?? '—'}
                  <small className="ks-muted">{item.breadcrumb?.split(' > ').slice(1).join(' · ') || 'Overview'}</small>
                </button></td>
                <td data-label="Collection">{labels.get(podOf(item.uri)) ?? podOf(item.uri)}</td>
                <td data-label="Tokens">{sectionTokens(item.text)}</td>
              </tr>
            ))}</tbody>
          </table></div>
          {section && <section className="ks-card">
            <h3>{section.breadcrumb?.replaceAll(' > ', ' · ')}</h3>
            <p className="ks-pack__text">{preview}</p>
            <Disclosure summary="For developers">
              <p className="ks-pack__uri">{section.uri} · {section.lane} · {section.why}</p>
              {preview !== section.text && <pre className="ks-pack__text">{section.text}</pre>}
            </Disclosure>
          </section>}
          {pack.status === 'ready' && !pack.data.items.length && <p className="ks-muted">No sections for this task. Try words from a document title.</p>}
          {pack.status === 'error' && <ErrorState title="Could not load sections" error={pack.error} onRetry={pack.reload} />}
        </div>}
      </div>
    </section>
  )
}

function HitColumns() {
  return (
    <thead>
      <tr>
        <th scope="col" aria-label="Place" />
        <th scope="col">Section</th>
        <th scope="col">Collection</th>
        <th scope="col">Status</th>
        <th scope="col" className="ks-num">
          Word match
        </th>
        <th scope="col" className="ks-num">
          Meaning match
        </th>
        <th scope="col" className="ks-num">
          Combined
        </th>
      </tr>
    </thead>
  )
}

function SearchState({ failure, onRetry }: { failure?: ReactNode; onRetry?: () => void }) {
  return <>
    <MetricStrip label="Search results" className={failure ? '' : 'ks-pending-dots'} items={['Results', FILTER_LABEL.clearance, FILTER_LABEL.lifecycle, FILTER_LABEL.validity].map(label => ({
      label, value: failure ? '—' : '···',
    }))} />
    <div className="ks-table-wrap">
      <table className="ks-table ks-stacked ks-hits" aria-label="Search results"><HitColumns /></table>
      {failure ?? <Loading rows={6} onRetry={onRetry} label="Searching…" />}
    </div>
  </>
}
